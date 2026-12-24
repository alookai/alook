import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getActiveDoNamesForMachine: vi.fn(),
  getEarliestNextRunMs: vi.fn(async () => null),
  listDueEventsForOwner: vi.fn(async () => []),
  claimDueEventOccurrences: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  dispatchBotPrivateInboxEvent: vi.fn(async () => ({ outcome: "dispatched" })),
  withD1Retry: vi.fn(async <T>(op: () => Promise<T>) => op()),
}))

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

vi.mock("@alook/shared/bot-private-inbox-dispatch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/bot-private-inbox-dispatch")>()
  return {
    ...actual,
    dispatchBotPrivateInboxEvent: (...args: unknown[]) => mocks.dispatchBotPrivateInboxEvent(...args),
  }
})

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    createDb: () => ({}),
    withD1Retry: <T>(op: () => Promise<T>, opts?: unknown) => mocks.withD1Retry(op, opts),
    queries: {
      ...actual.queries,
      communityMachine: {
        ...actual.queries.communityMachine,
        getActiveDoNamesForMachine: (...args: unknown[]) => mocks.getActiveDoNamesForMachine(...args),
      },
      communitySchedule: {
        ...actual.queries.communitySchedule,
        getEarliestNextRunMs: (...args: unknown[]) => mocks.getEarliestNextRunMs(...args),
        listDueEventsForOwner: (...args: unknown[]) => mocks.listDueEventsForOwner(...args),
        claimDueEventOccurrences: (...args: unknown[]) =>
          mocks.claimDueEventOccurrences.getMockImplementation()
            ? mocks.claimDueEventOccurrences(...args)
            : (actual.queries.communitySchedule.claimDueEventOccurrences as (...a: unknown[]) => Promise<unknown[]>)(...args),
      },
    },
  }
})

import { OwnerScheduleDurableObject } from "./owner-schedule-do"

describe("OwnerScheduleDurableObject doNamesCache eviction", () => {
  it("evicts a rejected machine DO-name lookup so the next push retries and succeeds", async () => {
    const stubFetch = vi.fn(async () => new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
    const env = {
      DB: {} as D1Database,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({ fetch: stubFetch })),
      },
    } as unknown as Env
    const ctx = {
      storage: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => undefined),
        setAlarm: vi.fn(async () => undefined),
        deleteAlarm: vi.fn(async () => undefined),
        deleteAll: vi.fn(async () => undefined),
      },
    } as unknown as DurableObjectState

    mocks.getActiveDoNamesForMachine
      .mockRejectedValueOnce(new Error("transient D1 failure"))
      .mockResolvedValueOnce(["do-machine-1"])

    const obj = new OwnerScheduleDurableObject(ctx, env) as unknown as {
      pushAgentEventToMachine(
        machineId: string,
        command: { type: "agent:event" },
        doNamesCache: Map<string, Promise<string[]>>,
      ): Promise<{ sent: number }>
    }

    const cache = new Map<string, Promise<string[]>>()
    const cmd = { type: "agent:event" as const }
    await expect(obj.pushAgentEventToMachine("mach-1", cmd, cache)).rejects.toThrow("transient D1 failure")
    await Promise.resolve()
    expect(cache.has("mach-1")).toBe(false)

    await expect(obj.pushAgentEventToMachine("mach-1", cmd, cache)).resolves.toEqual({ sent: 1 })
    expect(mocks.getActiveDoNamesForMachine).toHaveBeenCalledTimes(2)
    expect(stubFetch).toHaveBeenCalledTimes(1)
  })

  it("rejects sync-alarm and resync-bots with 403 when body.ownerUserId mismatches X-Alook-Schedule-Owner", async () => {
    const env = {
      DB: {} as D1Database,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({ fetch: vi.fn() })),
      },
    } as unknown as Env
    const ctx = {
      storage: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => undefined),
        setAlarm: vi.fn(async () => undefined),
        deleteAlarm: vi.fn(async () => undefined),
        deleteAll: vi.fn(async () => undefined),
      },
    } as unknown as DurableObjectState

    const obj = new OwnerScheduleDurableObject(ctx, env)
    const syncMismatch = await obj.fetch(new Request("http://internal/sync-alarm", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alook-Schedule-Owner": "owner-a",
      },
      body: JSON.stringify({ ownerUserId: "owner-b" }),
    }))
    expect(syncMismatch.status).toBe(403)

    const resyncMismatch = await obj.fetch(new Request("http://internal/resync-bots", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alook-Schedule-Owner": "owner-a",
      },
      body: JSON.stringify({ ownerUserId: "owner-b", botIds: ["bot-1"] }),
    }))
    expect(resyncMismatch.status).toBe(403)
    expect(mocks.getEarliestNextRunMs).not.toHaveBeenCalled()

    // Empty header falls back to persisted ownerUserId in storage instead of bypassing mismatch check
    ;(ctx.storage.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce("owner-stored")
    const emptyHeaderMismatch = await obj.fetch(new Request("http://internal/sync-alarm", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alook-Schedule-Owner": "   ",
      },
      body: JSON.stringify({ ownerUserId: "owner-other" }),
    }))
    expect(emptyHeaderMismatch.status).toBe(403)
    expect(mocks.getEarliestNextRunMs).not.toHaveBeenCalled()
  })

  it("isolates Batch-2 transient D1 retries inside alarm() so Batch-1 version updates never re-run and drop due occurrences", async () => {
    mocks.dispatchBotPrivateInboxEvent.mockClear()
    mocks.getEarliestNextRunMs.mockResolvedValue(null)
    mocks.withD1Retry.mockImplementation(async <T>(op: () => Promise<T>) => {
      try {
        return await op()
      } catch {
        return await op()
      }
    })

    const dueEvents = [
      {
        id: "sch_1",
        ownerUserId: "owner-1",
        createdByUserId: "bot-1",
        title: "Job 1",
        description: "",
        startAtMs: 1_700_000_000_000,
        durationMinutes: 30,
        timeZone: "UTC",
        recurrence: { freq: "daily", interval: 1 },
        occurrenceCount: 0,
        nextRunAtMs: 1_700_000_000_000,
        sourceMessageId: "msg_1",
        sourceChannelId: "ch_1",
        version: 1,
        createdAtMs: 1_699_999_000_000,
        updatedAtMs: 1_699_999_000_000,
      },
    ]
    mocks.listDueEventsForOwner.mockResolvedValueOnce(dueEvents as never)

    let phase1Calls = 0
    let phase2Calls = 0
    let version = 1
    mocks.claimDueEventOccurrences.mockImplementation(async (_db, events, nowMs, options) => {
      const opts = options as { withRetry?: <T>(op: () => Promise<T>, route: string) => Promise<T> } | undefined
      const run = <T>(route: string, op: () => Promise<T>) => (opts?.withRetry ? opts.withRetry(op, route) : op())
      const claimed = await run("owner-schedule:claim-due-update", async () => {
        phase1Calls += 1
        const ev = (events as typeof dueEvents)[0]!
        if (version !== ev.version) return []
        version += 1
        return [ev]
      })
      if (claimed.length === 0) return []
      return run("owner-schedule:claim-due-insert", async () => {
        phase2Calls += 1
        if (phase2Calls === 1) throw new Error("D1_ERROR: transient network reset")
        const ev = claimed[0]!
        return [{
          event: { ...ev, version },
          run: {
            id: "srun_1",
            ownerUserId: ev.ownerUserId,
            eventId: ev.id,
            eventVersion: ev.version,
            botUserId: ev.createdByUserId,
            scheduledAtMs: ev.nextRunAtMs!,
            sourceMessageId: ev.sourceMessageId,
            sourceChannelId: ev.sourceChannelId,
            titleSnapshot: ev.title,
            descriptionSnapshot: ev.description,
            status: "pending",
            lastError: null,
            ackedAtMs: null,
            ackResult: null,
            createdAtMs: nowMs as number,
            updatedAtMs: nowMs as number,
          },
          inboxEvent: {
            id: "bpi_1",
            ownerUserId: ev.ownerUserId,
            botUserId: ev.createdByUserId,
            sourceKind: "schedule",
            sourceId: ev.id,
            sourceRefId: "srun_1",
            dedupeKey: String(ev.nextRunAtMs),
            direction: "inbound",
            senderId: null,
            senderLabel: null,
            chatLabel: null,
            eventType: "schedule.triggered",
            summary: ev.title,
            promptText: "",
            status: "pending",
            lastError: null,
            createdAtMs: nowMs as number,
            dispatchedAtMs: null,
          },
        }]
      })
    })

    const writeDataPoint = vi.fn()
    const env = {
      DB: {} as D1Database,
      WS_DO: { idFromName: vi.fn((n: string) => n), get: vi.fn(() => ({ fetch: vi.fn() })) },
      ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    } as unknown as Env
    const ctx = {
      storage: {
        get: vi.fn(async () => "owner-1"),
        put: vi.fn(async () => undefined),
        setAlarm: vi.fn(async () => undefined),
        deleteAlarm: vi.fn(async () => undefined),
        deleteAll: vi.fn(async () => undefined),
      },
    } as unknown as DurableObjectState

    try {
      const obj = new OwnerScheduleDurableObject(ctx, env)
      await obj.alarm()
      expect(phase1Calls).toBe(1)
      expect(phase2Calls).toBe(2)
      expect(mocks.dispatchBotPrivateInboxEvent).toHaveBeenCalledTimes(1)
      expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
        indexes: ["operation:schedule.alarm_fire:api"],
        blobs: ["operation", "schedule.alarm_fire", "owner-1", "api", "server", "", "schedule", "dispatched", "ok", "", ""],
      }))
      expect(mocks.dispatchBotPrivateInboxEvent.mock.calls[0]?.[3]).not.toHaveProperty("prefetchedRun")

      writeDataPoint.mockClear()
      mocks.listDueEventsForOwner.mockResolvedValueOnce(dueEvents as never)
      mocks.claimDueEventOccurrences.mockResolvedValueOnce([
        {
          event: dueEvents[0]!,
          run: { id: "srun_skip", ownerUserId: "owner-1", eventId: "sch_1", eventVersion: 1, botUserId: "bot-1", scheduledAtMs: 1_700_000_000_000, status: "pending" },
          inboxEvent: { id: "bpi_skip", ownerUserId: "owner-1", botUserId: "bot-1", status: "pending" },
        },
        {
          event: dueEvents[0]!,
          run: { id: "srun_err", ownerUserId: "owner-1", eventId: "sch_1", eventVersion: 1, botUserId: "bot-1", scheduledAtMs: 1_700_000_000_000, status: "pending" },
          inboxEvent: { id: "bpi_err", ownerUserId: "owner-1", botUserId: "bot-1", status: "pending" },
        },
      ])
      mocks.dispatchBotPrivateInboxEvent
        .mockResolvedValueOnce({ outcome: "skipped" })
        .mockResolvedValueOnce({ outcome: "blocked_access" })
      await obj.alarm()
      expect(writeDataPoint.mock.calls.map((c) => c[0].blobs)).toEqual([
        ["operation", "schedule.alarm_fire", "owner-1", "api", "server", "", "schedule", "skipped", "cancelled", "", ""],
        ["operation", "schedule.alarm_fire", "owner-1", "api", "server", "", "schedule", "blocked_access", "error", "blocked_access", ""],
      ])
    } finally {
      mocks.claimDueEventOccurrences.mockReset()
      mocks.withD1Retry.mockImplementation(async <T>(op: () => Promise<T>) => op())
    }
  })
})
