import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BotAuditWakeBroadcastEvent, DispatchPrivateInboxOpts } from "@alook/shared/bot-private-inbox-dispatch"

const mocks = vi.hoisted(() => ({
  resyncBotPrivateInboxForBots: vi.fn(),
}))

vi.mock("@alook/shared/bot-private-inbox-dispatch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/bot-private-inbox-dispatch")>()
  return {
    ...actual,
    resyncBotPrivateInboxForBots: (...args: unknown[]) =>
      mocks.resyncBotPrivateInboxForBots(...args),
  }
})

import {
  broadcastBotAuditEvent,
  deferDisabledScheduleAlarms,
  resyncSystemPrivateInboxForBots,
  syncOwnerScheduleAlarm,
  syncOwnerScheduleAlarmsBatch,
} from "./daemon-im-audit"

const makeEnv = (fetchMock: ReturnType<typeof vi.fn>) =>
  ({ WS_DO_WORKER: { fetch: fetchMock } }) as never

const makeAuditEvent = (id: string, ownerUserId = "owner_1"): BotAuditWakeBroadcastEvent => ({
  botId: "bot_1",
  ownerUserId,
  id,
  kind: "wake_trigger",
  payload: {
    reason: "webhook",
    triggerId: "wh_1",
    triggerName: "GH",
    provider: "github",
    eventType: "push",
    summary: `Event ${id}`,
  },
  createdAt: "2026-12-24T00:00:00.000Z",
  launchId: `l_${id}`,
})

describe("daemon-im-audit service", () => {
  beforeEach(() => {
    mocks.resyncBotPrivateInboxForBots.mockReset()
  })

  it("syncOwnerScheduleAlarm posts single/multi eventIds and swallows network errors", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockRejectedValueOnce(new Error("ws-do down"))
    const env = makeEnv(fetchMock)

    await syncOwnerScheduleAlarm(env, "owner_1")
    await syncOwnerScheduleAlarm(env, "owner_1", { eventId: "ev_1", eventIds: ["ev_1"], reason: "run_updated" })
    await syncOwnerScheduleAlarm(env, "owner_1", {
      eventId: "ev_1",
      eventIds: ["ev_1", "ev_2"],
      reason: "run_updated",
    })
    await expect(syncOwnerScheduleAlarm(env, "owner_1")).resolves.toBeUndefined()

    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({
      ownerUserId: "owner_1",
    })
    expect(JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body))).toEqual({
      ownerUserId: "owner_1",
      eventId: "ev_1",
      reason: "run_updated",
    })
    expect(JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body))).toEqual({
      ownerUserId: "owner_1",
      eventId: "ev_1",
      eventIds: ["ev_1", "ev_2"],
      reason: "run_updated",
    })
  })

  it("broadcastBotAuditEvent succeeds on 2xx and throws on non-ok", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("err", { status: 503 }))
    const env = makeEnv(fetchMock)

    await expect(broadcastBotAuditEvent(env, makeAuditEvent("a1"))).resolves.toBeUndefined()
    await expect(broadcastBotAuditEvent(env, makeAuditEvent("a2"))).rejects.toThrow("503")
  })

  it("resyncSystemPrivateInboxForBots wires push, schedule grouping/dedup, audit 0/1/2..100/>100 chunking with partial-503 isolation, and waitUntil", async () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => Response.json({ sent: 1 }),
    )
    const env = makeEnv(fetchMock)
    const waitUntil = vi.fn()
    let capturedPushSingle!: (machineId: string, cmd: unknown) => Promise<{ sent: number }>
    let capturedOpts!: DispatchPrivateInboxOpts

    mocks.resyncBotPrivateInboxForBots.mockImplementationOnce(
      async (_db, pushSingle, _ownerId, _botIds, opts) => {
        capturedPushSingle = pushSingle as typeof capturedPushSingle
        capturedOpts = opts as DispatchPrivateInboxOpts
        return { attempted: 2, dispatched: 2, blocked: 0, dispatchedBotIds: ["bot_1"] }
      },
    )

    const result = await resyncSystemPrivateInboxForBots({} as never, env, "owner_1", ["bot_1"], {
      waitUntil,
    })
    expect(result.dispatched).toBe(2)
    expect(capturedOpts.waitUntil).toBe(waitUntil)

    // Single + batch push wiring
    await capturedPushSingle("mach_1", { type: "agent:event", launchId: "l1" })
    await capturedOpts.pushAgentEventsBatch!("mach_1", [
      { type: "agent:event", launchId: "l1" } as never,
      { type: "agent:event", launchId: "l2" } as never,
    ])
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/community-machine/by-id/mach_1/push")
    expect(String(fetchMock.mock.calls[1]![0])).toContain("/community-machine/by-id/mach_1/push-batch")

    // Schedule changes: multi-owner grouping + eventId deduplication
    fetchMock.mockClear()
    await capturedOpts.notifyScheduleChangesBatch!([
      { ownerUserId: "owner_1", eventId: "ev_1", reason: "run_updated" },
      { ownerUserId: "owner_1", eventId: "ev_2", reason: "run_updated" },
      { ownerUserId: "owner_1", eventId: "ev_1", reason: "run_updated" },
      { ownerUserId: "owner_2", eventId: "ev_3", reason: "run_updated" },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const bodies = fetchMock.mock.calls.map((c) => JSON.parse(String(c[1]?.body)))
    expect(bodies).toContainEqual({
      ownerUserId: "owner_1",
      eventId: "ev_1",
      eventIds: ["ev_1", "ev_2"],
      reason: "run_updated",
    })
    expect(bodies).toContainEqual({
      ownerUserId: "owner_2",
      eventId: "ev_3",
      reason: "run_updated",
    })

    // Audit batch: 0 events -> 0 calls, 1 event -> single endpoint, 2 events -> batch endpoint
    fetchMock.mockClear()
    await capturedOpts.broadcastBotAuditEventsBatch!([])
    expect(fetchMock).not.toHaveBeenCalled()

    await capturedOpts.broadcastBotAuditEventsBatch!([makeAuditEvent("only_1")])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/internal/broadcast-bot-audit-event")
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain("/internal/broadcast-bot-audit-events")

    fetchMock.mockClear()
    await capturedOpts.broadcastBotAuditEventsBatch!([makeAuditEvent("b1"), makeAuditEvent("b2")])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/internal/broadcast-bot-audit-events")

    // >100 events (105 -> chunks [100, 5]): chunk 1 returns 503, chunk 2 STILL runs, throws after loop
    fetchMock.mockReset()
    fetchMock
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const many = Array.from({ length: 105 }, (_, i) => makeAuditEvent(`m_${i}`))
    await expect(capturedOpts.broadcastBotAuditEventsBatch!(many)).rejects.toThrow("status 503")
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).events).toHaveLength(100)
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).events).toHaveLength(5)

    // Chunk 1 throws -> chunk 2 STILL runs, throws after loop
    fetchMock.mockReset()
    fetchMock
      .mockRejectedValueOnce(new Error("net reset"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(capturedOpts.broadcastBotAuditEventsBatch!(many)).rejects.toThrow("net reset")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("caps syncOwnerScheduleAlarmsBatch concurrency at <= 4 across >6 owners and honors waitUntil", async () => {
    let inFlight = 0
    let peakInFlight = 0
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => {
      inFlight += 1
      peakInFlight = Math.max(peakInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 10))
      inFlight -= 1
      return new Response(null, { status: 200 })
    })
    const env = makeEnv(fetchMock)

    await syncOwnerScheduleAlarmsBatch(env, [])
    expect(fetchMock).not.toHaveBeenCalled()

    const changes = Array.from({ length: 10 }, (_, idx) => ({
      ownerUserId: `owner_${idx}`,
      eventId: `ev_${idx}`,
      reason: "updated" as const,
    }))
    await syncOwnerScheduleAlarmsBatch(env, [
      ...changes,
      { ownerUserId: "owner_0", eventId: "ev_0_extra", reason: "updated" },
      { ownerUserId: "owner_0", eventId: "ev_0", reason: "updated" },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(10)
    expect(peakInFlight).toBeLessThanOrEqual(4)
    expect(peakInFlight).toBeGreaterThanOrEqual(2)

    fetchMock.mockClear()
    await deferDisabledScheduleAlarms(env, undefined)
    await deferDisabledScheduleAlarms(env, [])
    expect(fetchMock).not.toHaveBeenCalled()

    const pending: Promise<unknown>[] = []
    await deferDisabledScheduleAlarms(
      env,
      [{ ownerUserId: "owner_1", eventId: "ev_1" }],
      { waitUntil: (p) => { pending.push(p) } },
    )
    expect(pending).toHaveLength(1)
    await Promise.all(pending)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({
      ownerUserId: "owner_1",
      eventId: "ev_1",
      reason: "updated",
    })

    fetchMock.mockClear()
    await deferDisabledScheduleAlarms(env, [{ ownerUserId: "owner_2", eventId: "ev_2" }])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
