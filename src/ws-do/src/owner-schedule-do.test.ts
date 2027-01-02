import { describe, expect, it, vi } from "vitest"
import wsDoPkg from "../package.json"

const mocks = vi.hoisted(() => ({
  getActiveDoNamesForMachine: vi.fn<(...args: unknown[]) => Promise<string[]>>(),
  getEarliestNextRunMs: vi.fn<(...args: unknown[]) => Promise<number | null>>(async () => null),
  listDueEventsForOwner: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []),
  claimDueEventOccurrences: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  enqueuePrivateInboxEvent: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  dispatchBotPrivateInboxEventsBatch: vi.fn<
    (
      db: unknown,
      push: unknown,
      events?: ReadonlyArray<{ id: string }>,
      opts?: { onEventOutcome?: (ev: { id: string }, outcome: string) => void },
    ) => Promise<{
      attempted: number
      dispatched: number
      blocked: number
      dispatchedBotIds: string[]
      disabledScheduleCount?: number
    }>
  >(
    async (
      _db: unknown,
      _push: unknown,
      events: ReadonlyArray<{ id: string }> = [],
      opts?: { onEventOutcome?: (ev: { id: string }, outcome: string) => void },
    ) => {
      for (const event of events) opts?.onEventOutcome?.(event, "dispatched")
      return { attempted: events.length, dispatched: events.length, blocked: 0, dispatchedBotIds: [] }
    },
  ),
  resyncBotPrivateInboxForBots: vi.fn<
    (...args: unknown[]) => Promise<{
      attempted: number
      dispatched: number
      blocked: number
      dispatchedBotIds: string[]
      disabledScheduleCount?: number
    }>
  >(async () => ({
    attempted: 0,
    dispatched: 0,
    blocked: 0,
    dispatchedBotIds: [],
  })),
  withD1Retry: vi.fn(async (op: () => Promise<any>, _opts?: unknown): Promise<any> => op()),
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
    dispatchBotPrivateInboxEventsBatch: (
      db: unknown,
      push: unknown,
      events?: ReadonlyArray<{ id: string }>,
      opts?: { onEventOutcome?: (ev: { id: string }, outcome: string) => void },
    ) => mocks.dispatchBotPrivateInboxEventsBatch(db, push, events, opts),
    resyncBotPrivateInboxForBots: (...args: unknown[]) =>
      mocks.resyncBotPrivateInboxForBots(...args),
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
      communityBotPrivateInbox: {
        ...actual.queries.communityBotPrivateInbox,
        enqueuePrivateInboxEvent: (...args: unknown[]) =>
          mocks.enqueuePrivateInboxEvent.getMockImplementation()
            ? mocks.enqueuePrivateInboxEvent(...args)
            : (actual.queries.communityBotPrivateInbox.enqueuePrivateInboxEvent as (...a: unknown[]) => Promise<unknown>)(...args),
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

function makeHarness(opts?: {
  storedOwner?: string | null
  stubFetch?: ReturnType<typeof vi.fn>
  writeDataPoint?: ReturnType<typeof vi.fn>
}) {
  const stubFetch = opts?.stubFetch ?? vi.fn(async () => new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
  const env = {
    DB: {} as D1Database,
    WS_DO: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({ fetch: stubFetch })),
    },
    ...(opts?.writeDataPoint ? { ANALYTICS: { writeDataPoint: opts.writeDataPoint } as unknown as AnalyticsEngineDataset } : {}),
  } as unknown as Env
  const ctx = {
    storage: {
      get: vi.fn(async () => opts?.storedOwner ?? null),
      put: vi.fn(async () => undefined),
      setAlarm: vi.fn(async () => undefined),
      deleteAlarm: vi.fn(async () => undefined),
      deleteAll: vi.fn(async () => undefined),
    },
  } as unknown as DurableObjectState
  return { env, ctx, stubFetch, obj: new OwnerScheduleDurableObject(ctx, env) }
}

function makeClaimed(id: string, withInbox = true, nowMs = 1_700_000_000_000) {
  const event = {
    id: `sch_${id}`,
    ownerUserId: "owner-1",
    createdByUserId: "bot-1",
    title: `Job ${id}`,
    description: "",
    startAtMs: nowMs,
    durationMinutes: 30,
    timeZone: "UTC",
    recurrence: { freq: "daily", interval: 1 },
    occurrenceCount: 1,
    nextRunAtMs: nowMs,
    sourceMessageId: "msg_1",
    sourceChannelId: "ch_1",
    version: 1,
    createdAtMs: nowMs - 1_000_000,
    updatedAtMs: nowMs,
  }
  const run = {
    id: `srun_${id}`,
    ownerUserId: "owner-1",
    eventId: event.id,
    eventVersion: 1,
    botUserId: "bot-1",
    scheduledAtMs: nowMs,
    sourceMessageId: "msg_1",
    sourceChannelId: "ch_1",
    titleSnapshot: event.title,
    descriptionSnapshot: "",
    status: "pending" as const,
    lastError: null,
    ackedAtMs: null,
    ackResult: null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  }
  const inboxEvent = withInbox
    ? {
        id: `bpi_${id}`,
        ownerUserId: "owner-1",
        botUserId: "bot-1",
        sourceKind: "schedule" as const,
        sourceId: event.id,
        sourceRefId: run.id,
        dedupeKey: String(nowMs),
        direction: "inbound" as const,
        senderId: null,
        senderLabel: null,
        chatLabel: null,
        eventType: "schedule.triggered",
        summary: event.title,
        promptText: "",
        status: "pending" as const,
        lastError: null,
        createdAtMs: nowMs,
        dispatchedAtMs: null,
      }
    : null
  return { event, run, inboxEvent }
}

describe("OwnerScheduleDurableObject", () => {
  it("evicts a rejected machine DO-name lookup, returns { sent: 0 } without throwing, and succeeds on retry", async () => {
    const { obj, stubFetch } = makeHarness()
    mocks.getActiveDoNamesForMachine
      .mockRejectedValueOnce(new Error("transient D1 failure"))
      .mockResolvedValueOnce(["do-machine-1"])

    const internal = obj as unknown as {
      pushAgentEventToMachine(
        machineId: string,
        command: { type: "agent:event" },
        doNamesCache: Map<string, Promise<string[]>>,
      ): Promise<{ sent: number }>
    }
    const cache = new Map<string, Promise<string[]>>()
    const cmd = { type: "agent:event" as const }
    await expect(internal.pushAgentEventToMachine("mach-1", cmd, cache)).resolves.toEqual({ sent: 0 })
    await Promise.resolve()
    expect(cache.has("mach-1")).toBe(false)

    await expect(internal.pushAgentEventToMachine("mach-1", cmd, cache)).resolves.toEqual({ sent: 1 })
    expect(mocks.getActiveDoNamesForMachine).toHaveBeenCalledTimes(2)
    expect(stubFetch).toHaveBeenCalledTimes(1)
  })

  it("rejects sync-alarm and resync-bots with 403 when body.ownerUserId mismatches X-Alook-Schedule-Owner", async () => {
    const { obj, ctx } = makeHarness()
    const post = (path: string, body: unknown, ownerHeader: string) =>
      obj.fetch(
        new Request(`http://internal${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Alook-Schedule-Owner": ownerHeader },
          body: JSON.stringify(body),
        }),
      )

    expect((await post("/sync-alarm", { ownerUserId: "owner-b" }, "owner-a")).status).toBe(403)
    expect((await post("/resync-bots", { ownerUserId: "owner-b", botIds: ["bot-1"] }, "owner-a")).status).toBe(403)
    expect(mocks.getEarliestNextRunMs).not.toHaveBeenCalled()

    // Empty header falls back to persisted ownerUserId in storage instead of bypassing mismatch check
    ;(ctx.storage.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce("owner-stored")
    expect((await post("/sync-alarm", { ownerUserId: "owner-other" }, "   ")).status).toBe(403)
    expect(mocks.getEarliestNextRunMs).not.toHaveBeenCalled()
  })

  it("isolates Batch-2 transient D1 retries inside alarm() so Batch-1 version updates never re-run and drop due occurrences", async () => {
    mocks.dispatchBotPrivateInboxEventsBatch.mockClear()
    mocks.getEarliestNextRunMs.mockResolvedValue(null)
    mocks.withD1Retry.mockImplementation(async <T>(op: () => Promise<T>) => {
      try {
        return await op()
      } catch {
        return await op()
      }
    })

    const c1 = makeClaimed("1")
    mocks.listDueEventsForOwner.mockResolvedValueOnce([c1.event] as never)

    let phase1Calls = 0
    let phase2Calls = 0
    let version = 1
    mocks.claimDueEventOccurrences.mockImplementation(async (_db, events, _nowMs, options) => {
      const opts = options as { withRetry?: <T>(op: () => Promise<T>, route: string) => Promise<T> } | undefined
      const run = <T>(route: string, op: () => Promise<T>) => (opts?.withRetry ? opts.withRetry(op, route) : op())
      const claimed = await run("owner-schedule:claim-due-update", async () => {
        phase1Calls += 1
        const ev = (events as Array<typeof c1.event>)[0]!
        if (version !== ev.version) return []
        version += 1
        return [ev]
      })
      if (claimed.length === 0) return []
      return run("owner-schedule:claim-due-insert", async () => {
        phase2Calls += 1
        if (phase2Calls === 1) throw new Error("D1_ERROR: transient network reset")
        return [{ ...c1, event: { ...c1.event, version } }]
      })
    })

    const writeDataPoint = vi.fn()
    const { obj } = makeHarness({ storedOwner: "owner-1", writeDataPoint })
    try {
      await obj.alarm()
      expect(phase1Calls).toBe(1)
      expect(phase2Calls).toBe(2)
      expect(mocks.dispatchBotPrivateInboxEventsBatch).toHaveBeenCalledTimes(1)
      expect(mocks.dispatchBotPrivateInboxEventsBatch.mock.calls[0]?.[3]).not.toHaveProperty("prefetchedRun")
      expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
        indexes: ["operation:schedule.alarm_fire:api"],
        blobs: ["operation", "schedule.alarm_fire", "owner-1", "api", "server", wsDoPkg.version, "schedule", "dispatched", "ok", "", ""],
      }))

      writeDataPoint.mockClear()
      const cSkip = makeClaimed("skip")
      const cIgnored = makeClaimed("ign")
      const cPending = makeClaimed("pend")
      const cBlocked = makeClaimed("blk")
      const cUnmatched = makeClaimed("err")
      cSkip.inboxEvent!.status = "dispatched" as never
      mocks.listDueEventsForOwner.mockResolvedValueOnce([
        cSkip.event,
        cIgnored.event,
        cPending.event,
        cBlocked.event,
        cUnmatched.event,
      ] as never)
      mocks.claimDueEventOccurrences.mockResolvedValueOnce([cSkip, cIgnored, cPending, cBlocked, cUnmatched])
      mocks.dispatchBotPrivateInboxEventsBatch.mockImplementationOnce(
        async (_db, _push, events = [], opts) => {
          const cb = opts as { onEventOutcome?: (ev: { id: string }, outcome: string) => void } | undefined
          cb?.onEventOutcome?.(events[0]!, "ignored")
          cb?.onEventOutcome?.(events[1]!, "pending")
          cb?.onEventOutcome?.(events[2]!, "blocked_access")
          return { attempted: 3, dispatched: 0, blocked: 1, dispatchedBotIds: [] }
        },
      )
      await obj.alarm()
      expect(writeDataPoint.mock.calls.map((c) => c[0].blobs)).toEqual([
        ["operation", "schedule.alarm_fire", "owner-1", "api", "server", wsDoPkg.version, "schedule", "skipped", "cancelled", "", ""],
        ["operation", "schedule.alarm_fire", "owner-1", "api", "server", wsDoPkg.version, "schedule", "skipped", "cancelled", "", ""],
        [
          "operation", "schedule.alarm_fire", "owner-1", "api", "server",
          wsDoPkg.version, "schedule", "pending", "cancelled", "", "",
        ],
        ["operation", "schedule.alarm_fire", "owner-1", "api", "server", wsDoPkg.version, "schedule", "blocked_access", "error", "blocked_access", ""],
        [
          "operation", "schedule.alarm_fire", "owner-1", "api", "server",
          wsDoPkg.version, "schedule", "error", "error", "error", "",
        ],
      ])
    } finally {
      mocks.claimDueEventOccurrences.mockReset()
      mocks.withD1Retry.mockImplementation(async <T>(op: () => Promise<T>) => op())
    }
  })

  it("coalesces multiple eventIds in POST /sync-alarm into 1 /community-broadcast-batch request", async () => {
    mocks.getEarliestNextRunMs.mockResolvedValueOnce(null)
    const userStubFetch = vi.fn(async (_req: Request) => new Response(null, { status: 204 }))
    const { obj } = makeHarness({ storedOwner: "owner-1", stubFetch: userStubFetch })

    const res = await obj.fetch(
      new Request("http://internal/sync-alarm", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Alook-Schedule-Owner": "owner-1" },
        body: JSON.stringify({
          ownerUserId: "owner-1",
          eventId: "sch_1",
          eventIds: ["sch_1", "sch_2", "sch_1"],
          reason: "run_updated",
        }),
      }),
    )
    expect(res.status).toBe(200)
    expect(userStubFetch).toHaveBeenCalledTimes(1)
    const req = userStubFetch.mock.calls[0]?.[0] as Request
    expect(req.url).toBe("http://internal/community-broadcast-batch")
    const parsed = JSON.parse(await req.text()) as { events: Array<{ eventId: string }> }
    expect(parsed.events.map((e) => e.eventId)).toEqual(["sch_1", "sch_2"])
  })

  it("batches multi-run alarm(), deduplicates overlapping inFlightRuns, isolates partial enqueue failures, and wires 426 /push-batch + audit/schedule callbacks", async () => {
    mocks.dispatchBotPrivateInboxEventsBatch.mockReset()
    mocks.resyncBotPrivateInboxForBots.mockReset()
    mocks.enqueuePrivateInboxEvent.mockReset()
    mocks.getEarliestNextRunMs.mockResolvedValue(null)
    mocks.getActiveDoNamesForMachine.mockResolvedValue(["do-m1"])

    const stubFetch = vi.fn(async (req: Request) => {
      const pathname = new URL(req.url).pathname
      if (pathname === "/push-batch") return new Response("Expected WebSocket", { status: 426 })
      return Response.json({ sent: 1 })
    })
    const { obj } = makeHarness({ storedOwner: "owner-1", stubFetch })

    try {
      // 1. Multi-run alarm() batching + overlapping inFlightRuns dedup
      let releaseFirstBatch!: () => void
      const firstBatchGate = new Promise<void>((resolve) => {
        releaseFirstBatch = resolve
      })
      mocks.dispatchBotPrivateInboxEventsBatch.mockImplementationOnce(async () => {
        await firstBatchGate
        return { attempted: 2, dispatched: 2, blocked: 0, dispatchedBotIds: ["bot-1"] }
      })
      const c1 = makeClaimed("1")
      const c2 = makeClaimed("2")
      const c3 = makeClaimed("3")
      mocks.listDueEventsForOwner
        .mockResolvedValueOnce([c1.event, c2.event] as never)
        .mockResolvedValueOnce([c1.event, c3.event] as never)
      mocks.claimDueEventOccurrences
        .mockResolvedValueOnce([c1, c2])
        .mockResolvedValueOnce([c1, c3])

      const alarm1 = obj.alarm()
      await vi.waitFor(() => expect(mocks.dispatchBotPrivateInboxEventsBatch).toHaveBeenCalledTimes(1))
      const firstEvents = mocks.dispatchBotPrivateInboxEventsBatch.mock.calls[0]?.[2] as Array<{ id: string }>
      expect(firstEvents.map((e) => e.id)).toEqual(["bpi_1", "bpi_2"])

      // Overlapping alarm2 claims [srun_1, srun_3]; srun_1 is inFlight so only srun_3 dispatches
      await obj.alarm()
      expect(mocks.dispatchBotPrivateInboxEventsBatch).toHaveBeenCalledTimes(2)
      const secondEvents = mocks.dispatchBotPrivateInboxEventsBatch.mock.calls[1]?.[2] as Array<{ id: string }>
      expect(secondEvents.map((e) => e.id)).toEqual(["bpi_3"])
      releaseFirstBatch()
      await alarm1

      // 2. Partial enqueueScheduleInboxEvent rejection logs and isolates without aborting sibling run
      mocks.dispatchBotPrivateInboxEventsBatch.mockClear()
      const cFail = makeClaimed("fail", false)
      const cOk = makeClaimed("ok", true)
      mocks.listDueEventsForOwner.mockResolvedValueOnce([cFail.event, cOk.event] as never)
      mocks.claimDueEventOccurrences.mockResolvedValueOnce([cFail, cOk])
      mocks.enqueuePrivateInboxEvent.mockRejectedValueOnce(new Error("D1 enqueue failed"))

      await obj.alarm()
      expect(mocks.enqueuePrivateInboxEvent).toHaveBeenCalledTimes(1)
      expect(mocks.dispatchBotPrivateInboxEventsBatch).toHaveBeenCalledTimes(1)
      const okEvents = mocks.dispatchBotPrivateInboxEventsBatch.mock.calls[0]?.[2] as Array<{ id: string }>
      expect(okEvents.map((e) => e.id)).toEqual(["bpi_ok"])

      // 3. Callback wiring via /resync-bots: 426 /push-batch -> { sent: 0, unsupported: true }, audit + schedule broadcasts
      mocks.resyncBotPrivateInboxForBots.mockImplementationOnce(async (_db, _push, _owner, _bots, opts) => {
        const cb = opts as {
          pushAgentEventsBatch: (m: string, cmds: unknown[]) => Promise<{ sent: number; unsupported?: boolean }>
          broadcastBotAuditEventsBatch: (evs: unknown[]) => Promise<void>
          notifyScheduleChangesBatch: (chs: unknown[]) => Promise<void>
        }
        const batchRes = await cb.pushAgentEventsBatch("mach-1", [{ type: "agent:event" }, { type: "agent:event" }])
        expect(batchRes).toEqual({ sent: 0, unsupported: true })
        await cb.broadcastBotAuditEventsBatch([
          {
            botId: "bot-1",
            ownerUserId: "owner-1",
            id: "aud_1",
            kind: "wake_trigger",
            payload: { reason: "schedule", scheduleId: "sch_1", runId: "srun_1", title: "Job 1" },
            createdAt: "2026-12-24T00:00:00.000Z",
            launchId: "schrun_srun_1",
          },
        ])
        await cb.notifyScheduleChangesBatch([{ ownerUserId: "owner-1", eventId: "sch_1", reason: "run_updated" }])
        return { attempted: 1, dispatched: 1, blocked: 0, dispatchedBotIds: ["bot-1"] }
      })
      const resyncRes = await obj.fetch(
        new Request("http://internal/resync-bots", {
          method: "POST",
          headers: { "content-type": "application/json", "X-Alook-Schedule-Owner": "owner-1" },
          body: JSON.stringify({ ownerUserId: "owner-1", botIds: ["bot-1"] }),
        }),
      )
      expect(resyncRes.status).toBe(200)
      expect(await resyncRes.json()).toEqual({ attempted: 1, dispatched: 1, blocked: 0 })
    } finally {
      mocks.claimDueEventOccurrences.mockReset()
      mocks.enqueuePrivateInboxEvent.mockReset()
      mocks.dispatchBotPrivateInboxEventsBatch.mockReset()
      mocks.resyncBotPrivateInboxForBots.mockReset()
    }
  })

  it("re-syncs alarm post-dispatch in alarm() and /resync-bots only when schedules auto-disable", async () => {
    mocks.dispatchBotPrivateInboxEventsBatch.mockReset()
    mocks.resyncBotPrivateInboxForBots.mockReset()
    mocks.getEarliestNextRunMs.mockReset()
    const writeDataPoint = vi.fn()
    const { obj, ctx } = makeHarness({ storedOwner: "owner-1", writeDataPoint })
    const nextFutureMs = 1_800_000_000_000

    try {
      // 1. Happy path in alarm(): disabledScheduleCount absent -> syncAlarmFromD1 runs ONCE only
      const cOk = makeClaimed("ok")
      mocks.listDueEventsForOwner.mockResolvedValueOnce([cOk.event] as never)
      mocks.claimDueEventOccurrences.mockResolvedValueOnce([cOk])
      mocks.getEarliestNextRunMs.mockResolvedValueOnce(nextFutureMs)
      mocks.dispatchBotPrivateInboxEventsBatch.mockImplementationOnce(async (_db, _push, evs, opts) => {
        for (const ev of evs ?? []) opts?.onEventOutcome?.(ev, "dispatched")
        return { attempted: 1, dispatched: 1, blocked: 0, dispatchedBotIds: ["bot-1"] }
      })
      await obj.alarm()
      expect(mocks.getEarliestNextRunMs).toHaveBeenCalledTimes(1)
      expect(ctx.storage.deleteAlarm).not.toHaveBeenCalled()

      // 2. source_message_deleted in alarm() runs syncAlarmFromD1 twice, clears alarm, emits errorCode
      mocks.getEarliestNextRunMs.mockClear()
      writeDataPoint.mockClear()
      const cDel = makeClaimed("del")
      mocks.listDueEventsForOwner.mockResolvedValueOnce([cDel.event] as never)
      mocks.claimDueEventOccurrences.mockResolvedValueOnce([cDel])
      mocks.getEarliestNextRunMs
        .mockResolvedValueOnce(nextFutureMs)
        .mockResolvedValueOnce(null)
      mocks.dispatchBotPrivateInboxEventsBatch.mockImplementationOnce(async (_db, _push, evs, opts) => {
        for (const ev of evs ?? []) {
          opts?.onEventOutcome?.(
            { ...ev, lastError: "source_message_deleted" } as never,
            "blocked_access",
          )
        }
        return {
          attempted: 1,
          dispatched: 0,
          blocked: 1,
          dispatchedBotIds: [],
          disabledScheduleCount: 1,
        }
      })
      await obj.alarm()
      expect(mocks.getEarliestNextRunMs).toHaveBeenCalledTimes(2)
      expect(ctx.storage.deleteAlarm).toHaveBeenCalledTimes(1)
      expect(ctx.storage.deleteAll).toHaveBeenCalledTimes(1)
      expect(writeDataPoint).toHaveBeenCalledWith(
        expect.objectContaining({
          blobs: expect.arrayContaining(["schedule.alarm_fire", "source_message_deleted"]),
        }),
      )

      // 3. /resync-bots: 0 disabled -> 1 syncAlarmFromD1; >0 disabled -> 2 syncAlarmFromD1 + deleteAlarm
      mocks.getEarliestNextRunMs.mockClear()
      ;(ctx.storage.deleteAlarm as ReturnType<typeof vi.fn>).mockClear()
      mocks.getEarliestNextRunMs.mockResolvedValueOnce(nextFutureMs)
      mocks.resyncBotPrivateInboxForBots.mockResolvedValueOnce({
        attempted: 1,
        dispatched: 1,
        blocked: 0,
        dispatchedBotIds: ["bot-1"],
      })
      const resOk = await obj.fetch(
        new Request("http://internal/resync-bots", {
          method: "POST",
          headers: { "content-type": "application/json", "X-Alook-Schedule-Owner": "owner-1" },
          body: JSON.stringify({ ownerUserId: "owner-1", botIds: ["bot-1"] }),
        }),
      )
      expect(resOk.status).toBe(200)
      expect(mocks.getEarliestNextRunMs).toHaveBeenCalledTimes(1)
      expect(ctx.storage.deleteAlarm).not.toHaveBeenCalled()

      mocks.getEarliestNextRunMs.mockClear()
      mocks.getEarliestNextRunMs
        .mockResolvedValueOnce(nextFutureMs)
        .mockResolvedValueOnce(null)
      mocks.resyncBotPrivateInboxForBots.mockResolvedValueOnce({
        attempted: 1,
        dispatched: 0,
        blocked: 1,
        dispatchedBotIds: [],
        disabledScheduleCount: 1,
      })
      const resDel = await obj.fetch(
        new Request("http://internal/resync-bots", {
          method: "POST",
          headers: { "content-type": "application/json", "X-Alook-Schedule-Owner": "owner-1" },
          body: JSON.stringify({ ownerUserId: "owner-1", botIds: ["bot-1"] }),
        }),
      )
      expect(resDel.status).toBe(200)
      expect(mocks.getEarliestNextRunMs).toHaveBeenCalledTimes(2)
      expect(ctx.storage.deleteAlarm).toHaveBeenCalledTimes(1)
    } finally {
      mocks.claimDueEventOccurrences.mockReset()
      mocks.dispatchBotPrivateInboxEventsBatch.mockReset()
      mocks.resyncBotPrivateInboxForBots.mockReset()
      mocks.getEarliestNextRunMs.mockReset()
    }
  })
})
