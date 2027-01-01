import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BOT_REPLY_TTFT_EVENT, BOT_STEER_ACK_EVENT } from "@alook/shared/analytics"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { captureAnalyticsBeaconEvents, stubFakeRafQueue } from "@/test/analytics-test-helpers"
import {
  clearAnalyticsAccountState,
  isAnalyticsTimerFetchReady,
  peekAnalyticsTimerToken,
} from "@/lib/analytics-foundation"
import { useFinishFetchReadyAnalyticsTimer } from "@/hooks/community/use-analytics-timer"
import { serverMembershipKey, serverMembershipSchema } from "@/lib/community-db/schema"
import {
  handleBotAuditEvent,
  handleBotRuntimeUpdate,
  handleBotTaskUpdate,
} from "@/lib/community/ws/presence-machine-events"
import { communityKeys } from "@/lib/query-keys"
import {
  cancelBotReplyTtftForNonce,
  cancelBotSteerAck,
  failBotReplyTtftForNonce,
  finishBotSteerAck,
  observeBotReplyFirstDelta,
  observeBotTaskSteerReply,
  startBotReplyTtftForNonce,
  startBotSteerAck,
} from "./bot-interaction-spans"

function seedChannel(
  registry: Awaited<ReturnType<typeof createCommunityQueryOwner>>["registry"],
  id: string,
  type: "dm" | "group_dm" | "text",
  serverId: string | null,
  memberPreviewIds: string[] = [],
) {
  registry.collections.channels.utils.writeUpsert({
    id,
    serverId,
    categoryId: null,
    name: type === "text" ? id : null,
    topic: "",
    type,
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
    memberPreviewIds,
  })
}

function seedServerMembership(
  registry: Awaited<ReturnType<typeof createCommunityQueryOwner>>["registry"],
  serverId: string,
  userId: string,
  viewer = false,
) {
  registry.collections.serverMemberships.utils.writeUpsert(serverMembershipSchema.parse({
    id: serverMembershipKey(serverId, userId),
    serverId,
    userId,
    memberId: `mem_${serverId}_${userId}`,
    role: "member",
    viewer,
  }))
}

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

  it("emits real non-zero fetch, render, and paint_gpu spans for J23 bot.reply_ttft via post-commit paint", async () => {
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
    seedChannel(registry, "ch_bot", "text", "srv_1")
    seedServerMembership(registry, "srv_1", "bot_1")
    client.setQueryData(communityKeys.members("srv_1"), {
      pages: [{ members: [{ userId: "bot_1", isBot: true }, { userId: "u_human", isBot: false }] }],
      pageParams: [null],
    })

    const hook = renderHook(
      ({ tick }: { tick: number }) => {
        void tick
        useFinishFetchReadyAnalyticsTimer(BOT_REPLY_TTFT_EVENT, "ch_bot")
      },
      { initialProps: { tick: 0 } },
    )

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

    // Non-bot or self messages must not mark fetch_ready
    expect(observeBotReplyFirstDelta(client, "ch_bot", "u_human", "u_viewer", "srv_1")).toBe(false)
    expect(observeBotReplyFirstDelta(client, "ch_bot", "u_viewer", "u_viewer", "srv_1")).toBe(false)
    expect(isAnalyticsTimerFetchReady(BOT_REPLY_TTFT_EVENT, "ch_bot")).toBe(false)

    // WS bot reply arrives after 140ms network/LLM TTFT
    vi.advanceTimersByTime(140)
    expect(observeBotReplyFirstDelta(client, "ch_bot", "bot_1", "u_viewer", "srv_1")).toBe(true)
    expect(isAnalyticsTimerFetchReady(BOT_REPLY_TTFT_EVENT, "ch_bot")).toBe(true)

    // React reconciles & commits 18ms later, then double-rAF paints 32ms later
    vi.advanceTimersByTime(18)
    act(() => { hook.rerender({ tick: 1 }) })
    raf.flushNext(16)
    raf.flushNext(16)

    const events = await capture.flushAndRead()
    const op = events.find((e) => e.name === BOT_REPLY_TTFT_EVENT)
    const fetchSpan = events.find((e) => e.name === "ui.span.fetch" && e.surface === BOT_REPLY_TTFT_EVENT)
    const renderSpan = events.find((e) => e.name === "ui.span.render" && e.surface === BOT_REPLY_TTFT_EVENT)
    const paintSpan = events.find((e) => e.name === "ui.span.paint_gpu" && e.surface === BOT_REPLY_TTFT_EVENT)
    expect(op).toEqual(expect.objectContaining({
      kind: "operation",
      surface: "channel",
      target: "mention",
      outcome: "ok",
    }))
    expect(fetchSpan?.durationMs).toBe(140)
    expect(renderSpan?.durationMs).toBe(18)
    expect(paintSpan?.durationMs).toBe(32)
    hook.unmount()
  })

  it("enforces Hide My Bots fail-closed across servers, Group DMs, and 1:1 DMs", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    // Owner Bob's bot is globally known as kind="bot" (from srv_visible where hide_my_bots=0)
    // and is an accepted friend, yet masked in srv_hidden and gdm_hidden (hide_my_bots=1).
    registry.collections.profiles.utils.writeUpsert({
      id: "bot_bob",
      name: "BobBot",
      discriminator: "4444",
      avatar: null,
      avatarVersion: 0,
      kind: "bot",
      ownerUserId: "u_bob",
    })
    registry.collections.profiles.utils.writeUpsert({
      id: "bot_mine",
      name: "MyBot",
      discriminator: "1111",
      avatar: null,
      avatarVersion: 0,
      kind: "bot",
      ownerUserId: "u_viewer",
    })
    registry.collections.friendships.utils.writeUpsert({
      id: "fr_bob_bot",
      userId: "bot_bob",
      kind: "accepted",
    })
    seedChannel(registry, "ch_vis", "text", "srv_visible")
    seedChannel(registry, "ch_hid", "text", "srv_hidden")
    seedChannel(registry, "gdm_hid", "group_dm", null, ["u_viewer", "u_bob", "bot_bob"])
    seedChannel(registry, "dm_friend", "dm", null, ["u_viewer", "bot_bob"])
    seedChannel(registry, "dm_stranger", "dm", null, ["u_viewer", "bot_stranger"])
    registry.collections.profiles.utils.writeUpsert({
      id: "bot_stranger",
      name: "StrangerBot",
      discriminator: "9999",
      avatar: null,
      avatarVersion: 0,
      kind: "bot",
      ownerUserId: "u_stranger",
    })
    seedServerMembership(registry, "srv_visible", "bot_bob")
    seedServerMembership(registry, "srv_hidden", "bot_bob")
    seedServerMembership(registry, "srv_hidden", "bot_mine")

    client.setQueryData(communityKeys.members("srv_visible"), {
      pages: [{ members: [{ userId: "bot_bob", isBot: true }] }],
      pageParams: [null],
    })
    client.setQueryData(communityKeys.members("srv_hidden"), {
      pages: [{ members: [{ userId: "bot_bob", isBot: false }] }],
      pageParams: [null],
    })
    client.setQueryData(communityKeys.channelMembers("gdm_hid", "access"), {
      members: [{ userId: "bot_bob", isBot: false }],
    })

    // 1. Cross-server hide_my_bots=1: mentioning or replying from bot_bob in srv_hidden fails closed
    expect(startBotReplyTtftForNonce(
      client,
      { kind: "channel", id: "ch_hid", serverId: "srv_hidden" },
      "n_hid",
      { content: "hey @BobBot#4444", authorId: "u_viewer" },
    )).toBe(0)
    // Viewer's own bot in srv_hidden still works
    const mineToken = startBotReplyTtftForNonce(
      client,
      { kind: "channel", id: "ch_hid", serverId: "srv_hidden" },
      "n_mine",
      { content: "hey @MyBot#1111", authorId: "u_viewer" },
    )
    expect(mineToken).toBeGreaterThan(0)
    // Hidden bot_bob replying in ch_hid must NOT trigger fetch_ready on ch_hid
    expect(observeBotReplyFirstDelta(client, "ch_hid", "bot_bob", "u_viewer", "srv_hidden")).toBe(false)
    cancelBotReplyTtftForNonce("n_mine")

    // Non-member bot from srv_hidden (@MyBot#1111) mentioned in srv_visible fails closed
    expect(startBotReplyTtftForNonce(
      client,
      { kind: "channel", id: "ch_vis", serverId: "srv_visible" },
      "n_nonmember",
      { content: "hey @MyBot#1111", authorId: "u_viewer" },
    )).toBe(0)
    // Visible bot_bob in srv_visible succeeds
    expect(startBotReplyTtftForNonce(
      client,
      { kind: "channel", id: "ch_vis", serverId: "srv_visible" },
      "n_vis",
      { content: "hey @BobBot#4444", authorId: "u_viewer" },
    )).toBeGreaterThan(0)
    cancelBotReplyTtftForNonce("n_vis")

    // 2. Group DM hide_my_bots=1: masked bot_bob fails closed despite global profile + friendship,
    // while viewer's own bot in a Group DM remains visible
    expect(startBotReplyTtftForNonce(
      client,
      { kind: "dm", id: "gdm_hid" },
      "n_gdm",
      { content: "hey @BobBot#4444", authorId: "u_viewer" },
    )).toBe(0)
    seedChannel(registry, "gdm_mine", "group_dm", null, ["u_viewer", "bot_mine"])
    expect(startBotReplyTtftForNonce(
      client,
      { kind: "dm", id: "gdm_mine" },
      "n_gdm_mine",
      { content: "hey @MyBot#1111", authorId: "u_viewer" },
    )).toBeGreaterThan(0)
    cancelBotReplyTtftForNonce("n_gdm_mine")

    // 3. 1:1 DM: stranger or blocked bot fails closed; accepted friend bot succeeds as direct
    registry.collections.friendships.utils.writeUpsert({
      id: "fr_stranger_blocked",
      userId: "bot_stranger",
      kind: "blocked",
    })
    expect(startBotReplyTtftForNonce(
      client,
      { kind: "dm", id: "dm_stranger" },
      "n_stranger",
      { content: "hello", authorId: "u_viewer" },
    )).toBe(0)
    const dmToken = startBotReplyTtftForNonce(
      client,
      { kind: "dm", id: "dm_friend" },
      "n_friend",
      { content: "hello", authorId: "u_viewer" },
    )
    expect(dmToken).toBeGreaterThan(0)
    expect(failBotReplyTtftForNonce("n_friend", new Error("network down"))).toBe(true)
    expect(await capture.flushAndRead()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "operation",
        name: BOT_REPLY_TTFT_EVENT,
        surface: "dm",
        target: "direct",
        outcome: "error",
      }),
    ]))

    // Evicting oldest nonce when exceeding MAX_TRACKED_NONCES
    for (let i = 0; i < 35; i += 1) {
      startBotReplyTtftForNonce(client, { kind: "dm", id: "dm_friend" }, `n_cap_${i}`, {
        content: `msg ${i}`,
        authorId: "u_viewer",
      })
    }
    expect(failBotReplyTtftForNonce("n_cap_0", new Error("evicted"))).toBe(false)
    cancelBotReplyTtftForNonce("n_cap_34")
  })

  it("emits real fetch/render/paint_gpu spans for J24 bot.steer_ack (stop_turn + task_reply) and clears on account reset", async () => {
    const raf = stubFakeRafQueue()
    const { client, registry, runtime } = await createCommunityQueryOwner("u_viewer")
    registry.collections.profiles.utils.writeUpsert({
      id: "bot_1",
      name: "Claudette",
      discriminator: "5211",
      avatar: null,
      avatarVersion: 0,
      kind: "bot",
      ownerUserId: "u_viewer",
    })
    seedChannel(registry, "ch_task", "text", "srv_1")
    seedServerMembership(registry, "srv_1", "bot_1")

    // 1. profile_card stop_turn: WS turn_interrupt marks fetch_ready -> React commits -> double-rAF paints
    const stopHook = renderHook(
      ({ tick }: { tick: number }) => {
        void tick
        useFinishFetchReadyAnalyticsTimer(BOT_STEER_ACK_EVENT, "bot_1")
      },
      { initialProps: { tick: 0 } },
    )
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
    expect(isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, "bot_1")).toBe(true)
    vi.advanceTimersByTime(14)
    act(() => { stopHook.rerender({ tick: 1 }) })
    raf.flushNext(16)
    raf.flushNext(16)

    let events = await capture.flushAndRead()
    expect(events.find((e) => e.name === BOT_STEER_ACK_EVENT)).toEqual(expect.objectContaining({
      kind: "operation",
      surface: "profile_card",
      target: "stop_turn",
      outcome: "ok",
    }))
    expect(events.find((e) => e.name === "ui.span.fetch" && e.surface === BOT_STEER_ACK_EVENT)?.durationMs).toBe(65)
    expect(events.find((e) => e.name === "ui.span.render" && e.surface === BOT_STEER_ACK_EVENT)?.durationMs).toBe(14)
    expect(events.find((e) => e.name === "ui.span.paint_gpu" && e.surface === BOT_STEER_ACK_EVENT)?.durationMs).toBe(32)
    stopHook.unmount()

    // 2. task_detail task_reply: bot_task.update or bot reply marks fetch_ready -> React commits -> paint
    const taskHook = renderHook(
      ({ tick }: { tick: number }) => {
        void tick
        useFinishFetchReadyAnalyticsTimer(BOT_STEER_ACK_EVENT, "task_msg_1")
      },
      { initialProps: { tick: 0 } },
    )
    startBotSteerAck({ surface: "task_detail", target: "task_reply", matchId: "task_msg_1", timeoutMs: 10_000 })
    vi.advanceTimersByTime(90)
    handleBotTaskUpdate(
      {
        type: "community:bot_task.update",
        botId: "bot_1",
        messageId: "task_msg_1",
        state: "running",
      } as never,
      { queryClient: client, wsStore: runtime.ws } as never,
    )
    vi.advanceTimersByTime(22)
    act(() => { taskHook.rerender({ tick: 1 }) })
    raf.flushNext(16)
    raf.flushNext(16)
    events = await capture.flushAndRead()
    expect(events.find((e) => e.name === BOT_STEER_ACK_EVENT)).toEqual(expect.objectContaining({
      surface: "task_detail",
      target: "task_reply",
      outcome: "ok",
    }))
    expect(events.find((e) => e.name === "ui.span.fetch" && e.surface === BOT_STEER_ACK_EVENT)?.durationMs).toBe(90)
    expect(events.find((e) => e.name === "ui.span.render" && e.surface === BOT_STEER_ACK_EVENT)?.durationMs).toBe(22)
    expect(events.find((e) => e.name === "ui.span.paint_gpu" && e.surface === BOT_STEER_ACK_EVENT)?.durationMs).toBe(32)

    // Bot reply in task channel also marks task_reply ready (ignoring viewer self-messages)
    startBotSteerAck({ surface: "task_detail", target: "task_reply", matchId: "task_msg_2", timeoutMs: 10_000 })
    expect(observeBotTaskSteerReply(client, "task_msg_2", {
      channelId: "ch_task",
      authorId: "u_viewer",
      viewerId: "u_viewer",
      serverId: "srv_1",
    })).toBe(false)
    expect(observeBotTaskSteerReply(client, "task_msg_2", {
      channelId: "ch_task",
      authorId: "bot_1",
      viewerId: "u_viewer",
      serverId: "srv_1",
    })).toBe(true)
    expect(isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, "task_msg_2")).toBe(true)
    cancelBotSteerAck("task_msg_2")
    taskHook.unmount()

    // 3. Bot offline error & timeout
    startBotSteerAck({ surface: "profile_card", target: "stop_turn", matchId: "bot_2", timeoutMs: 10_000 })
    handleBotRuntimeUpdate(
      {
        type: "community:bot.runtime_update",
        bots: [{ botId: "bot_2", online: false, state: "idle", clones: [] } as never],
      },
      { queryClient: client, wsStore: runtime.ws } as never,
    )
    expect(await capture.flushAndRead()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: BOT_STEER_ACK_EVENT, outcome: "error", errorCode: "bot_offline" }),
    ]))

    startBotSteerAck({ surface: "profile_card", target: "stop_turn", matchId: "bot_3", timeoutMs: 5_000 })
    vi.advanceTimersByTime(5_000)
    expect(await capture.flushAndRead()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: BOT_STEER_ACK_EVENT, outcome: "timeout", errorCode: "ack_timeout" }),
    ]))

    // 4. P1-6: clearAnalyticsAccountState() tears down active steerAckTimeouts & replyTtftTokenByNonce
    startBotSteerAck({ surface: "profile_card", target: "stop_turn", matchId: "bot_leak", timeoutMs: 5_000 })
    startBotReplyTtftForNonce(client, { kind: "channel", id: "ch_task", serverId: "srv_1" }, "n_leak", {
      content: "@Claudette#5211 hi",
      authorId: "u_viewer",
    })
    clearAnalyticsAccountState()
    vi.advanceTimersByTime(10_000)
    expect(failBotReplyTtftForNonce("n_leak", new Error("stale"))).toBe(false)
    expect(finishBotSteerAck("bot_leak", { outcome: "error", errorCode: "stale" })).toBe(false)
    expect(await capture.flushAndRead()).toEqual([])
  })
})
