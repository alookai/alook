import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BOT_REPLY_TTFT_EVENT, BOT_STEER_ACK_EVENT } from "@alook/shared/analytics"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { captureAnalyticsBeaconEvents, stubFakeRafQueue } from "@/test/analytics-test-helpers"
import { peekAnalyticsTimerToken } from "@/lib/analytics-foundation"
import { handleBotAuditEvent, handleBotRuntimeUpdate } from "@/lib/community/ws/presence-machine-events"
import {
  cancelBotReplyTtftForNonce,
  cancelBotSteerAck,
  failBotReplyTtftForNonce,
  failBotSteerAck,
  finishBotSteerAck,
  observeBotReplyFirstDelta,
  startBotReplyTtftForNonce,
  startBotSteerAck,
} from "./bot-interaction-spans"

describe("J23/J24 bot interaction spans", () => {
  let capture: ReturnType<typeof captureAnalyticsBeaconEvents>

  beforeEach(() => {
    vi.useFakeTimers()
    capture = captureAnalyticsBeaconEvents()
  })

  afterEach(() => {
    capture.restore()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("tracks J23 bot.reply_ttft for @bot channel mentions from send to first bot reply paint with phase spans", async () => {
    const raf = stubFakeRafQueue()
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    registry.collections.profiles.utils.writeUpsert({
      id: "bot_1",
      name: "Claudette",
      discriminator: "5211",
      avatar: null,
      avatarVersion: 0,
      kind: "bot",
    })
    registry.collections.profiles.utils.writeUpsert({
      id: "u_human",
      name: "Alice",
      discriminator: "1001",
      avatar: null,
      avatarVersion: 0,
      kind: "human",
    })

    const scope = { kind: "channel" as const, id: "ch_bot", serverId: "srv_1" }
    expect(startBotReplyTtftForNonce(client, scope, "n_human", {
      content: "hi @Alice#1001",
      authorId: "u_viewer",
    })).toBe(0)

    const token = startBotReplyTtftForNonce(client, scope, "n_bot", {
      content: "please check @Claudette#5211",
      authorId: "u_viewer",
    })
    expect(token).toBeGreaterThan(0)
    expect(peekAnalyticsTimerToken(BOT_REPLY_TTFT_EVENT, "ch_bot")).toBe(token)

    // Non-bot or self messages must not finish the bot TTFT timer.
    expect(observeBotReplyFirstDelta(client, "ch_bot", "u_human", "u_viewer")).toBe(false)
    expect(observeBotReplyFirstDelta(client, "ch_bot", "u_viewer", "u_viewer")).toBe(false)
    expect(peekAnalyticsTimerToken(BOT_REPLY_TTFT_EVENT, "ch_bot")).toBe(token)

    vi.advanceTimersByTime(140)
    expect(observeBotReplyFirstDelta(client, "ch_bot", "bot_1", "u_viewer")).toBe(true)
    raf.flushNext(16)
    raf.flushNext(16)

    const events = await capture.flushAndRead()
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "operation",
        name: BOT_REPLY_TTFT_EVENT,
        surface: "channel",
        target: "mention",
        outcome: "ok",
      }),
      expect.objectContaining({
        kind: "operation",
        name: "ui.span.fetch",
        surface: BOT_REPLY_TTFT_EVENT,
        target: "fetch",
        outcome: "ok",
      }),
      expect.objectContaining({
        kind: "operation",
        name: "ui.span.render",
        surface: BOT_REPLY_TTFT_EVENT,
        target: "render",
        outcome: "ok",
      }),
      expect.objectContaining({
        kind: "operation",
        name: "ui.span.paint_gpu",
        surface: BOT_REPLY_TTFT_EVENT,
        target: "paint_gpu",
        outcome: "ok",
      }),
    ]))
  })

  it("tracks J23 bot.reply_ttft for 1:1 bot DMs, fails on send error, and isolates tokens on cancel", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    registry.collections.profiles.utils.writeUpsert({
      id: "bot_dm",
      name: "Evan",
      discriminator: "6524",
      avatar: null,
      avatarVersion: 0,
      kind: "bot",
    })
    registry.collections.channels.utils.writeUpsert({
      id: "dm_bot",
      serverId: null,
      categoryId: null,
      name: null,
      topic: "",
      type: "dm",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      position: 0,
      archived: false,
      createdAt: "2027-01-01T00:00:00.000Z",
      lastMessageAt: null,
      messageCount: 0,
      muted: false,
      tags: [],
      pending: false,
      memberPreviewIds: ["u_viewer", "bot_dm"],
    })

    const dmScope = { kind: "dm" as const, id: "dm_bot" }
    const token1 = startBotReplyTtftForNonce(client, dmScope, "n_fail", {
      content: "hello without mention",
      authorId: "u_viewer",
    })
    expect(token1).toBeGreaterThan(0)
    expect(failBotReplyTtftForNonce("n_fail", new Error("network down"))).toBe(true)

    const events = await capture.flushAndRead()
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "operation",
        name: BOT_REPLY_TTFT_EVENT,
        surface: "dm",
        target: "direct",
        outcome: "error",
      }),
    ]))

    const token2 = startBotReplyTtftForNonce(client, dmScope, "n_cancel", {
      content: "second attempt",
      authorId: "u_viewer",
    })
    expect(token2).toBeGreaterThan(0)
    cancelBotReplyTtftForNonce("n_cancel")
    expect(peekAnalyticsTimerToken(BOT_REPLY_TTFT_EVENT, "dm_bot")).toBe(0)
    expect(await capture.flushAndRead()).toEqual([])

    // Exceeding MAX_TRACKED_NONCES evicts the oldest tracked nonce cleanly.
    for (let i = 0; i < 35; i += 1) {
      startBotReplyTtftForNonce(client, dmScope, `n_cap_${i}`, {
        content: `msg ${i}`,
        authorId: "u_viewer",
      })
    }
    expect(failBotReplyTtftForNonce("n_cap_0", new Error("evicted"))).toBe(false)
    cancelBotReplyTtftForNonce("n_cap_34")
    expect(await capture.flushAndRead()).toEqual([])
  })

  it("tracks J24 bot.steer_ack across turn_interrupt ack, runtime offline error, timeout, and task_reply", async () => {
    const raf = stubFakeRafQueue()
    const { client, runtime } = await createCommunityQueryOwner("u_viewer")

    // 1. turn_interrupt audit event completes profile_card stop_turn cleanly on paint
    const stopToken = startBotSteerAck({
      surface: "profile_card",
      target: "stop_turn",
      matchId: "bot_1",
      timeoutMs: 10_000,
    })
    expect(stopToken).toBeGreaterThan(0)
    vi.advanceTimersByTime(65)
    handleBotAuditEvent(
      {
        type: "community:bot.audit_event",
        id: "ae_1",
        botId: "bot_1",
        kind: "turn_interrupt",
        payload: {},
        createdAt: "2027-01-01T00:00:00.000Z",
      },
      { queryClient: client, wsStore: runtime.ws } as never,
    )
    raf.flushNext(16)
    raf.flushNext(16)

    let events = await capture.flushAndRead()
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "operation",
        name: BOT_STEER_ACK_EVENT,
        surface: "profile_card",
        target: "stop_turn",
        outcome: "ok",
      }),
    ]))

    // 2. Bot going offline during stop_turn emits errorCode=bot_offline
    startBotSteerAck({ surface: "profile_card", target: "stop_turn", matchId: "bot_2", timeoutMs: 10_000 })
    handleBotRuntimeUpdate(
      {
        type: "community:bot.runtime_update",
        bots: [{
          botId: "bot_2",
          online: false,
          state: "idle",
          clones: [],
        } as never],
      },
      { queryClient: client, wsStore: runtime.ws } as never,
    )
    events = await capture.flushAndRead()
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "operation",
        name: BOT_STEER_ACK_EVENT,
        surface: "profile_card",
        target: "stop_turn",
        outcome: "error",
        errorCode: "bot_offline",
      }),
    ]))

    // 3. Timeout without ack emits outcome=timeout, errorCode=ack_timeout
    startBotSteerAck({ surface: "profile_card", target: "stop_turn", matchId: "bot_3", timeoutMs: 5_000 })
    vi.advanceTimersByTime(5_000)
    events = await capture.flushAndRead()
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "operation",
        name: BOT_STEER_ACK_EVENT,
        surface: "profile_card",
        target: "stop_turn",
        outcome: "timeout",
        errorCode: "ack_timeout",
      }),
    ]))

    // 4. Task detail reply steer ack: error + cancel token isolation
    const taskToken = startBotSteerAck({
      surface: "task_detail",
      target: "task_reply",
      matchId: "task_msg_1",
      timeoutMs: 10_000,
    })
    expect(failBotSteerAck("task_msg_1", new Error("send failed"), taskToken)).toBe(true)
    events = await capture.flushAndRead()
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "operation",
        name: BOT_STEER_ACK_EVENT,
        surface: "task_detail",
        target: "task_reply",
        outcome: "error",
      }),
    ]))

    const cancelToken = startBotSteerAck({
      surface: "task_detail",
      target: "task_reply",
      matchId: "task_msg_2",
      timeoutMs: 10_000,
    })
    cancelBotSteerAck("task_msg_2", cancelToken)
    expect(finishBotSteerAck("task_msg_2", { token: cancelToken })).toBe(false)
    vi.advanceTimersByTime(10_000)
    expect(await capture.flushAndRead()).toEqual([])
  })
})
