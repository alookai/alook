import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  WS_EVENTS,
  type CommunityWsEvent,
} from "@alook/shared"
import { ChannelAccessCache } from "./channel-access-cache"
import { createOwnedBotRuntimeState, handleOwnedBotRuntimeRequest } from "./owned-bot-runtime"
import {
  createLiveStatusPushCoalescerState,
  getPendingLiveStatusAlarmAt,
  handleLiveStatusPushAlarm,
  scheduleLiveStatusPush,
} from "./live-status-push"
import { handleUserFetch } from "./user-delivery"
import { createScopeRoomState } from "./scope-room"
import type { WsDurableContext } from "./internal"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"

function makeStorage() {
  const store = new Map<string, unknown>()
  let alarmAt: number | null = null
  return {
    store,
    getAlarmValue: () => alarmAt,
    storage: {
      get: vi.fn(async (key: string) => store.get(key)),
      put: vi.fn(async (key: string, value: unknown) => {
        store.set(key, structuredClone(value))
      }),
      delete: vi.fn(async (key: string) => store.delete(key)),
      getAlarm: vi.fn(async () => alarmAt),
      setAlarm: vi.fn(async (at: number) => {
        alarmAt = at
      }),
      deleteAlarm: vi.fn(async () => {
        alarmAt = null
      }),
    },
  }
}

function makeContext(opts: {
  sendBatch?: ReturnType<typeof vi.fn>
  storageHarness?: ReturnType<typeof makeStorage>
  sockets?: WebSocket[]
} = {}) {
  const harness = opts.storageHarness ?? makeStorage()
  const sendBatch = opts.sendBatch
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child() {
      return log
    },
  }
  const context: WsDurableContext = {
    ctx: {
      storage: harness.storage,
      getWebSockets: () => opts.sockets ?? [],
    } as unknown as DurableObjectState,
    env: {
      ...(sendBatch ? { TASK_QUEUE: { sendBatch } } : {}),
    } as unknown as Env,
    log: log as unknown as WsDurableContext["log"],
    typingDedup: new Map(),
    typingFanoutChains: new Map(),
    typingDedupMs: 1000,
    subrequestBatchSize: 40,
    channelAccessCache: new ChannelAccessCache(),
    scopeRoom: createScopeRoomState(),
    ownedBotRuntime: createOwnedBotRuntimeState(),
    liveStatusPush: createLiveStatusPushCoalescerState(),
    userAuthAlarm: { isUserDo: true },
  }
  return { context, harness, log }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("UserWsDurable coalesced mobile-live-status push", () => {
  it("immediately bypasses debounce on 0->N start and N->0 auto-dismiss, coalesces routine bursts across hibernation, and dedupes unchanged runtime", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-30T00:00:00.000Z"))
    const sendBatch = vi.fn(async () => ({}))
    const harness = makeStorage()
    const { context } = makeContext({ sendBatch, storageHarness: harness })

    const postRuntime = (body: unknown) =>
      handleOwnedBotRuntimeRequest(
        context,
        new Request("http://internal/owned-bot-runtime", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [INTERNAL_USER_TARGET_HEADER]: "u1",
          },
          body: JSON.stringify(body),
        }),
      )

    // 1. 0 -> 1 working bot triggers IMMEDIATE bypass (0ms)
    const r1 = await postRuntime({
      op: "upsert_bot",
      botId: "bot_1",
      machineId: "m1",
      online: true,
      state: "working",
    })
    expect(r1.status).toBe(200)
    expect(sendBatch).toHaveBeenCalledTimes(1)
    expect(sendBatch).toHaveBeenLastCalledWith([
      {
        body: {
          version: 1,
          kind: "mobile-live-status",
          viewerUserId: "u1",
          revision: 1,
          issuedAtMs: Date.now(),
          urgency: "immediate",
        },
      },
    ])

    // 2. Unchanged live-bot set (idle clone churn) produces ZERO enqueues and ZERO alarm writes
    const rIdle = await postRuntime({
      op: "upsert_bot",
      botId: "bot_2",
      machineId: "m1",
      online: true,
      state: "idle",
    })
    expect(rIdle.status).toBe(200)
    expect(sendBatch).toHaveBeenCalledTimes(1)
    expect(harness.getAlarmValue()).toBeNull()

    // 3. Routine live-bot count increase (1 -> 2) coalesces via 10s min-interval alarm
    vi.advanceTimersByTime(1_000)
    await postRuntime({
      op: "upsert_bot",
      botId: "bot_2",
      machineId: "m1",
      online: true,
      state: "working",
    })
    expect(sendBatch).toHaveBeenCalledTimes(1)
    const expectedDue = Date.parse("2026-12-30T00:00:10.000Z")
    expect(harness.getAlarmValue()).toBe(expectedDue)

    // Rapid follow-up burst (2 -> 3) reuses existing pending alarm without extra enqueue
    vi.advanceTimersByTime(500)
    await postRuntime({
      op: "upsert_bot",
      botId: "bot_3",
      machineId: "m1",
      online: true,
      state: "working",
    })
    expect(sendBatch).toHaveBeenCalledTimes(1)
    expect(harness.getAlarmValue()).toBe(expectedDue)

    // 4. Simulate DO hibernation (fresh in-memory coalescer state, same persisted ctx.storage)
    const woken = makeContext({ sendBatch, storageHarness: harness })
    expect(await getPendingLiveStatusAlarmAt(woken.context)).toBe(expectedDue)

    // Early alarm wake (e.g. user-auth alarm) preserves live-status deadline without premature enqueue
    vi.advanceTimersByTime(2_000)
    expect(await handleLiveStatusPushAlarm(woken.context)).toBe(false)
    expect(sendBatch).toHaveBeenCalledTimes(1)

    // At due time, alarm flushes coalesced revision 2 cleanly
    vi.setSystemTime(expectedDue)
    expect(await handleLiveStatusPushAlarm(woken.context)).toBe(true)
    expect(sendBatch).toHaveBeenCalledTimes(2)
    expect(sendBatch).toHaveBeenLastCalledWith([
      {
        body: {
          version: 1,
          kind: "mobile-live-status",
          viewerUserId: "u1",
          revision: 2,
          issuedAtMs: expectedDue,
          urgency: "coalesced",
        },
      },
    ])

    // 5. >0 -> 0 offline_machine triggers IMMEDIATE auto-dismiss enqueue (revision 3)
    vi.advanceTimersByTime(1_000)
    await handleOwnedBotRuntimeRequest(
      woken.context,
      new Request("http://internal/owned-bot-runtime", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [INTERNAL_USER_TARGET_HEADER]: "u1",
        },
        body: JSON.stringify({ op: "offline_machine", machineId: "m1" }),
      }),
    )
    expect(sendBatch).toHaveBeenCalledTimes(3)
    expect(sendBatch).toHaveBeenLastCalledWith([
      {
        body: expect.objectContaining({
          kind: "mobile-live-status",
          viewerUserId: "u1",
          revision: 3,
          urgency: "immediate",
        }),
      },
    ])
  })

  it("triggers immediate enqueue on BOT_TASK_UPDATE blocked/done, coalesces running, and ignores sync even with 0 sockets", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-30T01:00:00.000Z"))
    const sendBatch = vi.fn(async () => ({}))
    const { context, harness } = makeContext({ sendBatch, sockets: [] })

    const postCommunityEvent = (event: CommunityWsEvent) =>
      handleUserFetch(
        context,
        new Request("http://internal/community-broadcast", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [INTERNAL_USER_TARGET_HEADER]: "u1",
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
          body: JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }),
        }),
        new URL("http://internal/community-broadcast"),
      )

    // "sync" is a browser resync hint -> 0 enqueues
    await postCommunityEvent({
      type: WS_EVENTS.BOT_TASK_UPDATE,
      botId: "*",
      channelId: "*",
      messageId: "*",
      state: "sync",
      updatedAt: "2026-12-30T01:00:00.000Z",
    })
    expect(sendBatch).not.toHaveBeenCalled()
    expect(harness.getAlarmValue()).toBeNull()

    // "running" -> coalesced via 2s debounce alarm (0ms since lastEnqueuedAtMs = 0)
    await postCommunityEvent({
      type: WS_EVENTS.BOT_TASK_UPDATE,
      botId: "bot_1",
      channelId: "ch_1",
      messageId: "msg_1",
      state: "running",
      updatedAt: "2026-12-30T01:00:00.000Z",
    })
    expect(sendBatch).not.toHaveBeenCalled()
    expect(harness.getAlarmValue()).toBe(Date.now() + 2_000)

    // "blocked" escalates to immediate bypass right away (cancelling pending debounce)
    vi.advanceTimersByTime(500)
    await postCommunityEvent({
      type: WS_EVENTS.BOT_TASK_UPDATE,
      botId: "bot_1",
      channelId: "ch_1",
      messageId: "msg_1",
      state: "blocked",
      updatedAt: "2026-12-30T01:00:00.500Z",
    })
    expect(sendBatch).toHaveBeenCalledTimes(1)
    expect(sendBatch).toHaveBeenLastCalledWith([
      {
        body: expect.objectContaining({
          kind: "mobile-live-status",
          viewerUserId: "u1",
          revision: 1,
          urgency: "immediate",
        }),
      },
    ])

    // "done" also triggers immediate bypass via /community-broadcast-batch
    await handleUserFetch(
      context,
      new Request("http://internal/community-broadcast-batch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [INTERNAL_USER_TARGET_HEADER]: "u1",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          events: [{
            type: WS_EVENTS.BOT_TASK_UPDATE,
            botId: "bot_1",
            channelId: "ch_1",
            messageId: "msg_1",
            state: "done",
            updatedAt: "2026-12-30T01:00:01.000Z",
            schemaVersion: BUSINESS_SCHEMA_VERSION,
          }],
        }),
      }),
      new URL("http://internal/community-broadcast-batch"),
    )
    expect(sendBatch).toHaveBeenCalledTimes(2)
  })

  it("no-ops gracefully without TASK_QUEUE binding and logs non-fatally when sendBatch fails", async () => {
    const noQueue = makeContext()
    await expect(scheduleLiveStatusPush(noQueue.context, "u1", "immediate")).resolves.toBeUndefined()
    expect(noQueue.harness.getAlarmValue()).toBeNull()

    const failingQueue = vi.fn(async () => {
      throw new Error("queue down")
    })
    const withErr = makeContext({ sendBatch: failingQueue })
    await expect(scheduleLiveStatusPush(withErr.context, "u1", "immediate")).resolves.toBeUndefined()
    expect(withErr.log.warn).toHaveBeenCalledWith(
      "mobile_live_status_enqueue_failed",
      expect.objectContaining({ viewerUserId: "u1", errorName: "Error" }),
    )
  })
})
