import { WS_EVENTS } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockWebSocket } from "../__mocks__/cf"
import {
  cleanupHarness,
  createDO,
  mockGetBotBinding,
  mockGetBotPresenceStates,
  mockGetFriendUserIds,
  mockGetProfile,
  mockListActiveBotIdsForOwner,
  mockListDmPeerUserIds,
  mockListGroupDmPeerUserIds,
  mockListServerIdsForUser,
  mockListVisibleServerIdsForBot,
  mockResolveChannelRecipientUserIds,
  mockResolveHiddenBotChannelKeys,
  mockStubFetch,
  resetHarness,
} from "./test-harness"
import {
  broadcastWakeTyping,
  getWakeTypingSeq,
  reconcileWakeTypingFromReady,
} from "./machine-wake-typing"
import { sendPresenceSnapshot } from "./presence-typing"
import { broadcastBotStatusUpdate, broadcastBotStatusUpdates, filterPresenceSnapshotBots } from "./ws-actor-egress"

function createMachineDo() {
  const ctx = createDO()
  const machineWs = createMockWebSocket()
  machineWs.serializeAttachment({
    type: "community-machine",
    authenticated: true,
    machineId: "m-1",
    userId: "owner_u",
  })
  ctx.getWebSockets.mockReturnValue([machineWs])
  return { ...ctx, machineWs }
}

function makeWsDoContext(durable: ReturnType<typeof createDO>["durable"], env: ReturnType<typeof createDO>["env"]) {
  return {
    env,
    ctx: (durable as unknown as { ctx: never }).ctx,
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    subrequestBatchSize: 10,
    typingFanoutChains: new Map<string, Promise<void>>(),
  } as never
}

function spyWsDoDispatches(
  env: ReturnType<typeof createDO>["env"],
  forwardToOriginal = false,
  onFetch?: (req: Request, body: string) => Response | undefined,
) {
  const dispatches: Array<{ doName: string; url: string; body: string }> = []
  const origIdFromName = env.WS_DO.idFromName
  const origGet = env.WS_DO.get
  const targetedDoNames: string[] = []
  const sentPayloads: Array<Record<string, unknown>> = []
  env.WS_DO.idFromName = ((name: string) => {
    targetedDoNames.push(name)
    return forwardToOriginal ? origIdFromName(name) : (name as unknown as DurableObjectId)
  }) as typeof env.WS_DO.idFromName
  env.WS_DO.get = ((id: unknown) => {
    const stub = forwardToOriginal ? origGet(id as never) : null
    return {
      fetch: async (req: Request) => {
        const body = await req.clone().text().catch(() => "")
        dispatches.push({ doName: String(id), url: req.url, body })
        if (body) sentPayloads.push(JSON.parse(body) as Record<string, unknown>)
        const custom = onFetch?.(req, body)
        if (custom) return custom
        return stub ? stub.fetch(req) : new Response(JSON.stringify({ sent: 1 }), { status: 200 })
      },
    }
  }) as typeof env.WS_DO.get
  return {
    dispatches,
    targetedDoNames,
    sentPayloads,
    restore: () => {
      env.WS_DO.idFromName = origIdFromName
      env.WS_DO.get = origGet
    },
  }
}

function makeStealthWakeCmd(channelId: string, launchId?: string) {
  return {
    type: "agent:wake" as const,
    agentId: "bot_1",
    config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
    unreadNotice: { channelId },
    ...(launchId ? { launchId } : {}),
  }
}

describe("Hide My Bots WS-DO security regression suite", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("suppresses channelRoom TYPING_START in hidden server channels and unicasts ONLY to owner when readable, keeping DMs and open servers on channelRoom", async () => {
    const { durable, env } = createMachineDo()

    mockResolveHiddenBotChannelKeys.mockResolvedValue(
      new Map<string, string | null>([
        ["bot_1\u0000ch_hidden_owner_readable", "owner_u"],
        ["bot_1\u0000ch_hidden_unattended", null],
      ]),
    )
    mockResolveChannelRecipientUserIds.mockResolvedValue({
      channelType: "text",
      serverId: "srv_1",
      recipientUserIds: ["viewer_u"],
    })

    const spy = spyWsDoDispatches(env)
    const commands = [
      makeStealthWakeCmd("ch_hidden_owner_readable", "w_1"),
      makeStealthWakeCmd("ch_hidden_unattended", "w_2"),
      makeStealthWakeCmd("ch_dm", "w_3"),
      makeStealthWakeCmd("ch_open", "w_4"),
    ]
    const res = await durable.fetch(
      new Request("http://internal/forward-agent-wake-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commands }),
      }),
    )
    expect(res.status).toBe(200)
    spy.restore()

    // 1. Hidden server channel where owner IS readable: 0 channelRoom frames, 1 owner unicast frame!
    expect(spy.dispatches.filter((d) => d.doName === "room:channel:ch_hidden_owner_readable")).toEqual([])
    const ownerUnicasts = spy.dispatches.filter((d) => d.doName === "user:owner_u")
    expect(ownerUnicasts).toHaveLength(1)
    expect(ownerUnicasts[0]!.url).toBe("http://internal/community-broadcast")
    const ownerFrame = JSON.parse(ownerUnicasts[0]!.body) as Record<string, unknown>
    expect(ownerFrame).toMatchObject({
      type: WS_EVENTS.TYPING_START,
      channelId: "ch_hidden_owner_readable",
      userId: "bot_1",
      name: "Stealth",
      discriminator: "6011",
      ttlMs: 30_000,
    })
    expect(ownerFrame.isBot).toBeUndefined()

    // 2. Hidden unattended private channel (owner NOT a member): 0 channelRoom frames AND 0 owner unicast frames!
    expect(spy.dispatches.some((d) => d.body.includes("ch_hidden_unattended"))).toBe(false)
    expect(spy.dispatches.some((d) => d.doName === "room:channel:ch_hidden_unattended")).toBe(false)

    // 3. Visible channels (1:1 DM + open server with hide_my_bots = 0): broadcast to channelRoom as before.
    expect(spy.dispatches.some((d) => d.doName === "room:channel:ch_dm" && d.url.endsWith("/room/typing"))).toBe(true)
    expect(spy.dispatches.some((d) => d.doName === "room:channel:ch_open" && d.url.endsWith("/room/typing"))).toBe(true)

    // Group 2 (P0-3): TYPING_START NEVER leaks isBot: true to browsers (even in DMs / group_dms / owner unicast)!
    expect(spy.dispatches.map((d) => d.body).join("\n")).not.toContain('"isBot"')
  })

  it("P0-3: broadcastWakeTyping in group_dm never emits isBot: true on TYPING_START", async () => {
    const { durable } = createMachineDo()

    mockResolveHiddenBotChannelKeys.mockResolvedValue(new Map())
    mockResolveChannelRecipientUserIds.mockResolvedValue({
      channelType: "group_dm",
      serverId: null,
      recipientUserIds: ["stranger_gdm_u"],
    })

    const res = await durable.fetch(
      new Request("http://internal/forward-agent-wake-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commands: [
            { type: "agent:wake", agentId: "bot_1", unreadNotice: { channelId: "ch_gdm_1" }, launchId: "w_gdm" },
          ],
        }),
      }),
    )
    expect(res.status).toBe(200)

    const typingBodies = await Promise.all(
      mockStubFetch.mock.calls.map(async ([req]) => (req instanceof Request ? await req.clone().text() : "")),
    )
    const serialized = typingBodies.join("\n")
    expect(serialized).toContain(WS_EVENTS.TYPING_START)
    expect(serialized).toContain("ch_gdm_1")
    expect(serialized).not.toContain('"isBot"')
  })

  it("H9: direct PRESENCE_SNAPSHOT filters non-friend Group DM bots from scopeUserIds/botStatuses and sorts onlineUserIds", async () => {
    const { durable, env } = createDO()
    const ws = createMockWebSocket()
    ws.serializeAttachment({
      type: "user",
      authenticated: true,
      userId: "viewer_u",
      sessionId: "sess_1",
      sessionValidUntil: Date.now() + 60_000,
    })

    mockGetFriendUserIds.mockResolvedValue(["bot_friend"])
    mockListDmPeerUserIds.mockResolvedValue([])
    mockListGroupDmPeerUserIds.mockResolvedValue(["bot_gdm_stranger", "human_z", "human_a"])
    mockListActiveBotIdsForOwner.mockResolvedValue(["bot_owned"])
    mockGetBotPresenceStates.mockResolvedValue({
      botUserIds: new Set(["bot_friend", "bot_gdm_stranger", "bot_owned"]),
      onlineBotUserIds: new Set(["bot_gdm_stranger", "bot_friend"]),
      botStatuses: [
        { userId: "bot_friend", statusEmoji: "⚡", statusText: "Working" },
        { userId: "bot_gdm_stranger", statusEmoji: "💭", statusText: "Thinking" },
        { userId: "bot_owned", statusEmoji: "⚡", statusText: "Building" },
      ],
    })
    mockStubFetch.mockImplementation(async (req: Request) => {
      if (req.url.includes("/presence")) {
        return new Response(JSON.stringify({ online: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    await sendPresenceSnapshot(makeWsDoContext(durable, env), ws as unknown as WebSocket, "viewer_u")

    expect(ws.send).toHaveBeenCalledTimes(1)
    const frame = JSON.parse(ws.send.mock.calls[0]![0] as string) as {
      type: string
      onlineUserIds: string[]
      scope: string
      scopeUserIds: string[]
      botStatuses: Array<{ userId: string }>
    }
    expect(frame.type).toBe(WS_EVENTS.PRESENCE_SNAPSHOT)
    expect(frame.scope).toBe("direct")
    // Non-friend Group DM bot MUST NOT appear in scopeUserIds or botStatuses!
    expect(frame.scopeUserIds).not.toContain("bot_gdm_stranger")
    expect(frame.botStatuses.map((b) => b.userId)).not.toContain("bot_gdm_stranger")
    // Accepted friend & owned bots remain visible.
    expect(frame.scopeUserIds).toEqual(expect.arrayContaining(["bot_friend", "bot_owned"]))
    // onlineUserIds is uniformly sorted (zero head/tail bot partitioning!).
    expect(frame.onlineUserIds).toEqual([...frame.onlineUserIds].sort())
  })

  it("M5 & P2-1: bot STATUS_UPDATE only fans out to visible servers and accepted friends, excluding Group DM and unfriended DM peers", async () => {
    const { durable, env } = createDO()
    mockListServerIdsForUser.mockResolvedValue(["srv_hidden", "srv_open"])
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_open"])
    mockGetFriendUserIds.mockResolvedValue(["friend_u", "owner_u"])
    mockListDmPeerUserIds.mockResolvedValue(["unfriended_dm_peer_u"])
    mockListGroupDmPeerUserIds.mockResolvedValue(["gdm_stranger_u"])

    const { targetedDoNames, sentPayloads } = spyWsDoDispatches(env, true)

    await broadcastBotStatusUpdate(makeWsDoContext(durable, env), "bot_1", {
      statusEmoji: "⚡",
      statusText: "Working on it",
    })

    expect(mockListVisibleServerIdsForBot).toHaveBeenCalledTimes(1)
    expect(targetedDoNames.some((n) => n.includes("srv_hidden"))).toBe(false)
    expect(targetedDoNames.some((n) => n.includes("srv_open"))).toBe(true)
    expect(targetedDoNames.some((n) => n.includes("gdm_stranger_u"))).toBe(false)
    expect(targetedDoNames.some((n) => n.includes("unfriended_dm_peer_u"))).toBe(false)
    expect(targetedDoNames.some((n) => n.includes("friend_u"))).toBe(true)
    expect(targetedDoNames.some((n) => n.includes("owner_u"))).toBe(true)
    // Round 7 A-P0-2: visible-audience bot STATUS_UPDATE carries isBot: true (never ownerUserId)
    // so Web/SDK reducers can fence off non-bot surfaces, while hidden servers/strangers get 0 frames.
    expect(sentPayloads.length).toBeGreaterThan(0)
    expect(JSON.stringify(sentPayloads)).toContain('"isBot":true')
    expect(JSON.stringify(sentPayloads)).not.toContain('"ownerUserId"')
  })

  it(
    "Maia R4 P1-1: bot owner receives live STATUS_UPDATE (isBot: true, no ownerUserId) with 0 servers/friends",
    async () => {
    const { durable, env } = createDO()
    mockListVisibleServerIdsForBot.mockResolvedValue([])
    mockGetFriendUserIds.mockResolvedValue([])
    mockListDmPeerUserIds.mockResolvedValue(["unfriended_dm_peer_u"])
    mockListGroupDmPeerUserIds.mockResolvedValue(["gdm_stranger_u"])

    const { targetedDoNames, sentPayloads } = spyWsDoDispatches(env, true)

    await broadcastBotStatusUpdate(
      makeWsDoContext(durable, env),
      "bot_1",
      { statusEmoji: "⚡", statusText: "Working on it" },
      "owner_only_u",
    )

    expect(targetedDoNames.some((n) => n.includes("owner_only_u"))).toBe(true)
    expect(targetedDoNames.some((n) => n.includes("unfriended_dm_peer_u"))).toBe(false)
    expect(targetedDoNames.some((n) => n.includes("gdm_stranger_u"))).toBe(false)
    expect(sentPayloads.length).toBeGreaterThan(0)
    expect(JSON.stringify(sentPayloads)).toContain('"isBot":true')
    expect(JSON.stringify(sentPayloads)).not.toContain('"ownerUserId"')
  })

  it("P1-Sec-2: broadcastWakeTyping suppresses channelRoom TYPING_START in hidden Group DMs and unicasts ONLY to participant owner", async () => {
    const { durable, env } = createDO()
    mockResolveHiddenBotChannelKeys.mockResolvedValue(
      new Map<string, string | null>([
        ["bot_1\u0000gdm_mixed_with_owner", "owner_u"],
        ["bot_1\u0000gdm_thread_with_owner", "owner_u"],
        ["bot_1\u0000gdm_without_owner", null],
      ]),
    )
    const { dispatches } = spyWsDoDispatches(env)

    await broadcastWakeTyping(makeWsDoContext(durable, env), [
      makeStealthWakeCmd("gdm_mixed_with_owner"),
      makeStealthWakeCmd("gdm_thread_with_owner"),
      makeStealthWakeCmd("gdm_without_owner"),
      makeStealthWakeCmd("dm_owner"),
    ])

    // Zero channelRoom dispatches for ANY hidden Group DM or Group DM side-thread
    expect(dispatches.some((d) => d.doName === "room:channel:gdm_mixed_with_owner")).toBe(false)
    expect(dispatches.some((d) => d.doName === "room:channel:gdm_thread_with_owner")).toBe(false)
    expect(dispatches.some((d) => d.doName === "room:channel:gdm_without_owner")).toBe(false)

    // Participant owner gets unicast TYPING_START for gdm_mixed_with_owner & gdm_thread_with_owner (no isBot)
    const ownerChannelIds = dispatches
      .filter((d) => d.doName === "user:owner_u" && d.url === "http://internal/community-broadcast")
      .map((d) => {
        const parsed = JSON.parse(d.body) as Record<string, unknown>
        expect(parsed.type).toBe(WS_EVENTS.TYPING_START)
        expect(parsed.userId).toBe("bot_1")
        expect(parsed.ttlMs).toBe(30_000)
        expect(parsed.isBot).toBeUndefined()
        return parsed.channelId
      })
      .sort()
    expect(ownerChannelIds).toEqual(["gdm_mixed_with_owner", "gdm_thread_with_owner"])

    // Group DM without owner: 0 frames sent to anyone
    expect(dispatches.some((d) => d.body.includes("gdm_without_owner"))).toBe(false)

    // 1:1 DM still broadcasts via channelRoom
    expect(dispatches.some((d) => d.doName === "room:channel:dm_owner" && d.url.endsWith("/room/typing"))).toBe(true)
  })

  it("P2-1: filterPresenceSnapshotBots enforces explicit discriminated mode (direct_allowlist vs pre_filtered_server)", () => {
    const statuses = [
      { userId: "bot_visible", statusEmoji: "⚡", statusText: "Active" },
      { userId: "bot_hidden", statusEmoji: "🤖", statusText: "Secret" },
      { userId: "viewer_u", statusEmoji: null, statusText: "Self" },
    ]
    const direct = filterPresenceSnapshotBots({
      viewerId: "viewer_u",
      candidateBotIds: ["bot_visible", "bot_hidden", "viewer_u"],
      botStatuses: statuses,
      mode: { kind: "direct_allowlist", revealedBotIds: new Set(["bot_visible"]) },
    })
    expect(direct.scopeUserIds).toEqual(["bot_visible"])
    expect(direct.botStatuses.map((s) => s.userId)).toEqual(["bot_visible"])

    const server = filterPresenceSnapshotBots({
      viewerId: "viewer_u",
      candidateBotIds: ["bot_visible", "bot_hidden", "viewer_u"],
      botStatuses: statuses,
      mode: { kind: "pre_filtered_server" },
    })
    expect(server.scopeUserIds).toEqual(["bot_visible", "bot_hidden"])
    expect(server.botStatuses.map((s) => s.userId)).toEqual(["bot_visible", "bot_hidden"])
  })

  it("batches multi-bot broadcastBotStatusUpdates per visible server (with 400 fallback) and per direct peer while preserving hideMyBots", async () => {
    const { durable, env } = createDO()
    mockListVisibleServerIdsForBot.mockImplementation(async (_db, botId) => {
      if (botId === "bot_1") return ["srv_open", "srv_only1"]
      if (botId === "bot_2") return ["srv_open"]
      return [] // bot_3 is hidden on all servers
    })
    mockGetFriendUserIds.mockImplementation(async (_db, botId) => {
      if (botId === "bot_1") return ["friend_shared", "owner_u"]
      if (botId === "bot_2") return ["friend_shared", "owner_u"]
      return []
    })

    const spy = spyWsDoDispatches(env)
    await broadcastBotStatusUpdates(makeWsDoContext(durable, env), [
      { botUserId: "bot_1", status: { statusEmoji: null, statusText: null }, ownerUserId: "owner_u" },
      { botUserId: "bot_2", status: { statusEmoji: null, statusText: null }, ownerUserId: "owner_u" },
      { botUserId: "bot_3", status: { statusEmoji: null, statusText: null }, ownerUserId: "owner_u" },
    ])
    spy.restore()

    // srv_open gets 1 batched /room/server-broadcast with bot_1 + bot_2; srv_only1 gets 1 single payload for bot_1; hidden servers get 0
    const openServerCalls = spy.dispatches.filter((d) => d.doName === "room:server:srv_open")
    expect(openServerCalls).toHaveLength(1)
    expect(JSON.parse(openServerCalls[0]!.body)).toEqual({
      events: [
        { type: WS_EVENTS.STATUS_UPDATE, userId: "bot_1", statusEmoji: null, statusText: null, isBot: true },
        { type: WS_EVENTS.STATUS_UPDATE, userId: "bot_2", statusEmoji: null, statusText: null, isBot: true },
      ],
    })
    const only1ServerCalls = spy.dispatches.filter((d) => d.doName === "room:server:srv_only1")
    expect(only1ServerCalls).toHaveLength(1)
    expect(JSON.parse(only1ServerCalls[0]!.body)).toEqual({
      userId: "bot_1",
      event: { type: WS_EVENTS.STATUS_UPDATE, userId: "bot_1", statusEmoji: null, statusText: null, isBot: true },
    })

    // owner_u gets 1 /community-broadcast-batch for all 3 bots (including hidden bot_3); friend_shared gets 1 batch for bot_1 + bot_2 only
    const ownerCalls = spy.dispatches.filter((d) => d.doName === "user:owner_u")
    expect(ownerCalls).toHaveLength(1)
    expect(ownerCalls[0]!.url).toBe("http://internal/community-broadcast-batch")
    expect((JSON.parse(ownerCalls[0]!.body) as { events: Array<{ userId: string }> }).events.map((e) => e.userId)).toEqual([
      "bot_1",
      "bot_2",
      "bot_3",
    ])
    const friendCalls = spy.dispatches.filter((d) => d.doName === "user:friend_shared")
    expect(friendCalls).toHaveLength(1)
    expect(friendCalls[0]!.url).toBe("http://internal/community-broadcast-batch")
    expect((JSON.parse(friendCalls[0]!.body) as { events: Array<{ userId: string }> }).events.map((e) => e.userId)).toEqual([
      "bot_1",
      "bot_2",
    ])

    // Rolling-upgrade fallback: if old Room DO rejects { events } with 400, falls back to per-bot { userId, event }
    const fallbackSpy = spyWsDoDispatches(env, false, (req, body) => {
      if (req.url.endsWith("/room/server-broadcast") && body.includes('"events"')) {
        return new Response(JSON.stringify({ error: "invalid server broadcast payload" }), { status: 400 })
      }
      return undefined
    })
    await broadcastBotStatusUpdates(makeWsDoContext(durable, env), [
      { botUserId: "bot_1", status: { statusEmoji: "⚡", statusText: "Working" }, ownerUserId: "owner_u" },
      { botUserId: "bot_2", status: { statusEmoji: "⚡", statusText: "Working" }, ownerUserId: "owner_u" },
    ])
    fallbackSpy.restore()

    const singleServerFallbacks = fallbackSpy.dispatches
      .filter((d) => d.url.endsWith("/room/server-broadcast"))
      .map((d) => JSON.parse(d.body) as { userId?: string })
      .filter((b) => typeof b.userId === "string")
    expect(singleServerFallbacks.map((b) => b.userId).sort()).toEqual(["bot_1", "bot_1", "bot_2"])

    // Non-400 error responses (e.g. 503) log warn without silent swallowing
    const warnSpy = vi.fn()
    const errorSpy = spyWsDoDispatches(env, false, (req) =>
      req.url.endsWith("/room/server-broadcast") ? new Response("busy", { status: 503 }) : undefined,
    )
    const warnCtx = { ...(makeWsDoContext(durable, env) as object), log: { debug: () => {}, info: () => {}, warn: warnSpy, error: () => {} } } as never
    await broadcastBotStatusUpdates(warnCtx, [
      { botUserId: "bot_1", status: { statusEmoji: "⚡", statusText: "Working" }, ownerUserId: "owner_u" },
      { botUserId: "bot_2", status: { statusEmoji: "⚡", statusText: "Working" }, ownerUserId: "owner_u" },
    ])
    errorSpy.restore()
    expect(warnSpy).toHaveBeenCalledWith("server_room_broadcast_failed", {
      serverId: "srv_open",
      eventCount: 2,
      status: 503,
    })
    expect(warnSpy).toHaveBeenCalledWith("server_room_broadcast_failed", {
      serverId: "srv_only1",
      eventCount: 1,
      status: 503,
    })
  })

  it("suppresses wake TYPING_START for read_only bots under both hide_my_bots=0 and hide_my_bots=1", async () => {
    const { createMigratedDb } = await import("../../../shared/test/helpers/migrated-db")
    const realDb = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
    const migrated = createMigratedDb()
    try {
      const stamp = "2026-12-28T00:00:00.000Z"
      migrated.sqlite.exec(`
        INSERT INTO user (id, name, email, isBot, ownerUserId, deletedAt, discriminator) VALUES
          ('owner_u', 'Owner', 'owner@t.test', 0, NULL, NULL, '0001'),
          ('bot_vis_ro', 'VisRO', 'vro@t.test', 1, 'owner_u', NULL, '0011'),
          ('bot_hid_ro', 'HidRO', 'hro@t.test', 1, 'owner_u', NULL, '0012'),
          ('bot_vis_rw', 'VisRW', 'vrw@t.test', 1, 'owner_u', NULL, '0013');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_ro', 'RO', '1001', 'owner_u', '${stamp}');
        INSERT INTO community_server_member (
          id, server_id, user_id, role, hide_my_bots,
          allow_bot_in_private_without_owner, bot_access_mode, joined_at
        ) VALUES
          ('sm_own', 'srv_ro', 'owner_u', 'owner', 0, 0, 'read_write', '${stamp}'),
          ('sm_vro', 'srv_ro', 'bot_vis_ro', 'member', 0, 0, 'read_only', '${stamp}'),
          ('sm_hro', 'srv_ro', 'bot_hid_ro', 'member', 1, 0, 'read_only', '${stamp}'),
          ('sm_vrw', 'srv_ro', 'bot_vis_rw', 'member', 0, 0, 'read_write', '${stamp}');
        INSERT INTO community_channel (
          id, server_id, name, type, posting_policy, bot_default_permission,
          last_seq, last_visible_seq, created_at
        ) VALUES
          ('ch_srv', 'srv_ro', 'general', 'text', 'everyone', 'write', 1, 1, '${stamp}');
      `)
      mockResolveHiddenBotChannelKeys.mockImplementationOnce(
        async (_db: unknown, pairs: readonly { botId: string; channelId: string }[]) =>
          realDb.queries.communityUserProfile.resolveHiddenBotChannelKeys(migrated.db, pairs),
      )

      const { durable, env } = createDO()
      const { dispatches } = spyWsDoDispatches(env)
      const makeWake = (agentId: string, name: string) => ({
        type: "agent:wake" as const,
        agentId,
        config: { agentName: name, agentHandle: `@${name}#0001` },
        unreadNotice: { channelId: "ch_srv" },
      })

      await broadcastWakeTyping(makeWsDoContext(durable, env), [
        makeWake("bot_vis_ro", "VisRO"),
        makeWake("bot_hid_ro", "HidRO"),
        makeWake("bot_vis_rw", "VisRW"),
      ])

      const typingBodies = dispatches.map((d) => ({
        doName: d.doName,
        url: d.url,
        body: JSON.parse(d.body) as {
          senderUserId?: string
          userId?: string
          type?: string
        },
      }))
      // read_only bots emit 0 wake TYPING_START frames (both hide_my_bots=0 and hide_my_bots=1)
      expect(
        typingBodies.filter(
          (d) => d.body.senderUserId === "bot_vis_ro" || d.body.userId === "bot_vis_ro",
        ),
      ).toEqual([])
      expect(
        typingBodies.filter(
          (d) => d.body.senderUserId === "bot_hid_ro" || d.body.userId === "bot_hid_ro",
        ),
      ).toEqual([])
      // read_write bot on the same server still broadcasts room typing normally
      expect(
        typingBodies.some(
          (d) =>
            d.doName === "room:channel:ch_srv"
            && d.url.endsWith("/room/typing")
            && d.body.senderUserId === "bot_vis_rw",
        ),
      ).toBe(true)
    } finally {
      migrated.sqlite.close()
    }
  })

  it(
    "P1-3(a): emits immediate TYPING_STOP on silent completion for custom-status bots visible to spectators",
    async () => {
    const { durable, env, store, machineWs } = createMachineDo()
    store.set("community-machine-identity", {
      userId: "owner_u",
      machineId: "m-1",
      credentialHash: "hash-p13a",
    })
    store.set("community-machine-handle", { userId: "owner_u", machineId: "m-1" })
    mockGetBotBinding.mockResolvedValue({ machineId: "m-1", runtime: "claude", isActive: true } as never)
    // Owner-authored custom status suppresses STATUS_UPDATE on activity transitions.
    mockGetProfile.mockResolvedValue({ statusEmoji: "🎨", statusText: "Designing" })
    mockResolveHiddenBotChannelKeys.mockResolvedValue(new Map())
    const { dispatches } = spyWsDoDispatches(env)

    const wakeResp = await durable.fetch(new Request("http://internal/forward-agent-wake", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeStealthWakeCmd("ch_public_spectator")),
    }))
    expect(wakeResp.status).toBe(200)
    expect(dispatches.some((d) => {
      if (d.doName !== "room:channel:ch_public_spectator" || !d.url.endsWith("/room/typing")) return false
      const parsed = JSON.parse(d.body) as { event?: { type?: string; userId?: string } }
      return parsed.event?.type === WS_EVENTS.TYPING_START && parsed.event.userId === "bot_1"
    })).toBe(true)

    dispatches.length = 0
    await durable.webSocketMessage(
      machineWs as never,
      JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running", mainState: "running" }),
    )
    expect(dispatches.some((d) => d.body.includes(WS_EVENTS.TYPING_STOP))).toBe(false)
    expect(dispatches.some((d) => d.body.includes(WS_EVENTS.STATUS_UPDATE))).toBe(false)

    dispatches.length = 0
    await durable.webSocketMessage(
      machineWs as never,
      JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "idle", mainState: "idle" }),
    )
    expect(dispatches.some((d) => d.body.includes(WS_EVENTS.STATUS_UPDATE))).toBe(false)
    const stopDispatch = dispatches.find(
      (d) => d.doName === "room:channel:ch_public_spectator" && d.url.endsWith("/room/typing"),
    )
    expect(stopDispatch).toBeDefined()
    expect(JSON.parse(stopDispatch!.body)).toEqual({
      senderUserId: "bot_1",
      event: {
        type: WS_EVENTS.TYPING_STOP,
        channelId: "ch_public_spectator",
        userId: "bot_1",
      },
    })
  })

  it(
    "P1-3(b): emits per-channel TYPING_STOP when main or clone finishes silently while preserving Hide My Bots",
    async () => {
      vi.useFakeTimers()
      const baseMs = Date.UTC(2026, 11, 29, 12, 0, 0)
      vi.setSystemTime(baseMs)
      try {
        const { durable, env, store, machineWs } = createMachineDo()
        store.set("community-machine-identity", {
          userId: "owner_u",
          machineId: "m-1",
          credentialHash: "hash-p13b",
        })
        store.set("community-machine-handle", { userId: "owner_u", machineId: "m-1" })
        mockGetBotBinding.mockResolvedValue({ machineId: "m-1", runtime: "claude", isActive: true } as never)
        mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
        mockResolveHiddenBotChannelKeys.mockResolvedValue(
          new Map<string, string | null>([
            ["bot_1\u0000gdm_hidden_owner", "owner_u"],
            ["bot_1\u0000gdm_hidden_no_owner", null],
          ]),
        )
        const { dispatches } = spyWsDoDispatches(env)

        const sidechatClone = (status: "working" | "idle", channelId = "ch_sidechat") => ({
          handle: "bot_1#side",
          purpose: "Sidechat work",
          status,
          createdAt: "2026-12-29T12:00:00.000Z",
          channelId,
        })
        const sendActivity = (payload: Record<string, unknown>) =>
          durable.webSocketMessage(
            machineWs as never,
            JSON.stringify({ type: "agent_activity", agentId: "bot_1", ...payload }),
          )
        const sendWake = (channelId: string) =>
          durable.fetch(new Request("http://internal/forward-agent-wake", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(makeStealthWakeCmd(channelId)),
          }))
        const readStops = () =>
          dispatches
            .filter((d) => d.body.includes(WS_EVENTS.TYPING_STOP))
            .map((d) => ({ doName: d.doName, url: d.url, body: JSON.parse(d.body) as Record<string, unknown> }))

        // Seed active clone on ch_sidechat, then wake public ch_general, hidden gdm_hidden_owner,
        // hidden gdm_hidden_no_owner, and clone-bound ch_sidechat.
        await sendActivity({ state: "running", mainState: "idle", clones: [sidechatClone("working")] })
        await sendWake("ch_general")
        await sendWake("gdm_hidden_owner")
        await sendWake("gdm_hidden_no_owner")
        await sendWake("ch_sidechat")
        await sendActivity({ state: "running", mainState: "running", clones: [sidechatClone("working")] })

        // 1. Main finishes silently while sidechat clone stays working:
        //    ch_general -> channelRoom TYPING_STOP, gdm_hidden_owner -> owner unicast TYPING_STOP,
        //    gdm_hidden_no_owner -> 0 frames, ch_sidechat -> still working (no stop).
        dispatches.length = 0
        await sendActivity({ state: "running", mainState: "idle", clones: [sidechatClone("working")] })
        const mainStops = readStops()
        expect(mainStops).toContainEqual({
          doName: "room:channel:ch_general",
          url: "http://internal/room/typing",
          body: {
            senderUserId: "bot_1",
            event: { type: WS_EVENTS.TYPING_STOP, channelId: "ch_general", userId: "bot_1" },
          },
        })
        expect(mainStops).toContainEqual({
          doName: "user:owner_u",
          url: "http://internal/community-broadcast",
          body: expect.objectContaining({
            type: WS_EVENTS.TYPING_STOP,
            channelId: "gdm_hidden_owner",
            userId: "bot_1",
          }),
        })
        expect(dispatches.some((d) => d.doName === "room:channel:gdm_hidden_owner")).toBe(false)
        expect(dispatches.some((d) => d.doName === "room:channel:gdm_hidden_no_owner")).toBe(false)
        expect(dispatches.some((d) => d.doName === "room:channel:ch_sidechat")).toBe(false)
        expect(mainStops.some((d) => JSON.stringify(d).includes("gdm_hidden_no_owner"))).toBe(false)
        expect(mainStops.some((d) => JSON.stringify(d).includes("ch_sidechat"))).toBe(false)

        // 2. Main starts working on ch_general again; clone on ch_sidechat exits silently:
        //    ONLY ch_sidechat receives TYPING_STOP; ch_general stays active.
        await sendWake("ch_general")
        await sendActivity({ state: "running", mainState: "running", clones: [sidechatClone("working")] })
        dispatches.length = 0
        await sendActivity({ state: "running", mainState: "running", clones: [] })
        const cloneStops = readStops()
        expect(cloneStops).toEqual([{
          doName: "room:channel:ch_sidechat",
          url: "http://internal/room/typing",
          body: {
            senderUserId: "bot_1",
            event: { type: WS_EVENTS.TYPING_STOP, channelId: "ch_sidechat", userId: "bot_1" },
          },
        }])

        // 3. New sidechat clone spawned AFTER wake reclassifies channel out of main and stops on idle.
        await sendWake("ch_new_clone")
        await sendActivity({
          state: "running",
          mainState: "running",
          clones: [sidechatClone("working", "ch_new_clone")],
        })
        dispatches.length = 0
        await sendActivity({
          state: "running",
          mainState: "running",
          clones: [sidechatClone("idle", "ch_new_clone")],
        })
        expect(readStops()).toEqual([{
          doName: "room:channel:ch_new_clone",
          url: "http://internal/room/typing",
          body: {
            senderUserId: "bot_1",
            event: { type: WS_EVENTS.TYPING_STOP, channelId: "ch_new_clone", userId: "bot_1" },
          },
        }])

        // 4. After 30s TTL expiry, idle transition emits 0 stale TYPING_STOP frames.
        vi.advanceTimersByTime(31_000)
        dispatches.length = 0
        await sendActivity({ state: "idle", mainState: "idle" })
        expect(readStops()).toEqual([])

        // 5. /push bot:removed emits best-effort TYPING_STOP (fail-closed) and clears tracked state.
        await sendWake("ch_removed_bot")
        await sendWake("gdm_hidden_no_owner")
        await sendActivity({ state: "running", mainState: "running" })
        dispatches.length = 0
        await durable.fetch(new Request("http://internal/push", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "bot:removed", botId: "bot_1" }),
        }))
        expect(readStops()).toEqual([{
          doName: "room:channel:ch_removed_bot",
          url: "http://internal/room/typing",
          body: {
            senderUserId: "bot_1",
            event: { type: WS_EVENTS.TYPING_STOP, channelId: "ch_removed_bot", userId: "bot_1" },
          },
        }])
        expect(dispatches.some((d) => d.body.includes("gdm_hidden_no_owner"))).toBe(false)
        dispatches.length = 0
        await sendActivity({ state: "idle", mainState: "idle" })
        expect(readStops()).toEqual([])

        // 6. /force-close revokes/closes sockets and emits fail-closed TYPING_STOP via cached route with 0 D1 calls.
        await sendWake("ch_force_closed")
        await sendWake("gdm_hidden_no_owner")
        await sendActivity({ state: "running", mainState: "running" })
        dispatches.length = 0
        mockResolveHiddenBotChannelKeys.mockClear()
        await durable.fetch(new Request("http://internal/force-close", { method: "POST" }))
        expect(machineWs.close).toHaveBeenCalledWith(1008, "Revoked")
        expect((machineWs.deserializeAttachment() as { authenticated?: boolean }).authenticated).toBe(false)
        expect(mockResolveHiddenBotChannelKeys).not.toHaveBeenCalled()
        const concurrentWakeResp = await sendWake("ch_concurrent_after_revoke")
        expect(concurrentWakeResp.status).toBe(200)
        await expect(concurrentWakeResp.json()).resolves.toEqual({ attempted: 0, sent: 0 })
        expect(readStops()).toEqual([{
          doName: "room:channel:ch_force_closed",
          url: "http://internal/room/typing",
          body: {
            senderUserId: "bot_1",
            event: { type: WS_EVENTS.TYPING_STOP, channelId: "ch_force_closed", userId: "bot_1" },
          },
        }])
        expect(dispatches.some((d) => d.body.includes("gdm_hidden_no_owner"))).toBe(false)
        machineWs.serializeAttachment({
          type: "community-machine",
          authenticated: true,
          machineId: "m-1",
          userId: "owner_u",
        })
        store.set("community-machine-identity", {
          userId: "owner_u",
          machineId: "m-1",
          credentialHash: "hash-p13b",
        })
        store.set("community-machine-handle", { userId: "owner_u", machineId: "m-1" })

        // 7. Removing an idle clone with a tracked wake-typing channel emits TYPING_STOP cleanly.
        await sendActivity({
          state: "running",
          mainState: "running",
          clones: [sidechatClone("idle", "ch_idle_removed")],
        })
        await sendWake("ch_idle_removed")
        dispatches.length = 0
        await sendActivity({ state: "running", mainState: "running", clones: [] })
        expect(readStops()).toEqual([{
          doName: "room:channel:ch_idle_removed",
          url: "http://internal/room/typing",
          body: {
            senderUserId: "bot_1",
            event: { type: WS_EVENTS.TYPING_STOP, channelId: "ch_idle_removed", userId: "bot_1" },
          },
        }])

        // 8. TYPING_STOP uses cached route and succeeds even if D1 is unavailable.
        await sendWake("ch_stop_cached")
        await sendActivity({ state: "running", mainState: "running" })
        mockResolveHiddenBotChannelKeys.mockClear()
        dispatches.length = 0
        await expect(sendActivity({ state: "idle", mainState: "idle" })).resolves.toBeUndefined()
        expect(mockResolveHiddenBotChannelKeys).not.toHaveBeenCalled()
        expect(readStops()).toEqual([{
          doName: "room:channel:ch_stop_cached",
          url: "http://internal/room/typing",
          body: {
            senderUserId: "bot_1",
            event: { type: WS_EVENTS.TYPING_STOP, channelId: "ch_stop_cached", userId: "bot_1" },
          },
        }])
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it(
    "P1-1: aborts late TYPING_START after fast silent idle and serializes in-flight start before stop",
    async () => {
      const { durable, env, store, machineWs } = createMachineDo()
      store.set("community-machine-identity", {
        userId: "owner_u",
        machineId: "m-1",
        credentialHash: "hash-p11",
      })
      store.set("community-machine-handle", { userId: "owner_u", machineId: "m-1" })
      mockGetBotBinding.mockResolvedValue({ machineId: "m-1", runtime: "claude", isActive: true } as never)
      mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })

      const sendActivity = (state: "running" | "idle") =>
        durable.webSocketMessage(
          machineWs as never,
          JSON.stringify({ type: "agent_activity", agentId: "bot_1", state, mainState: state }),
        )
      const sendWake = (channelId: string) =>
        durable.fetch(new Request("http://internal/forward-agent-wake", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(makeStealthWakeCmd(channelId)),
        }))

      // (a) Fast silent completion during in-flight resolveWakeTypingTargets suppresses late TYPING_START.
      let releaseHiddenLookup!: (val: Map<string, string | null>) => void
      mockResolveHiddenBotChannelKeys.mockImplementationOnce(
        () => new Promise<Map<string, string | null>>((resolve) => { releaseHiddenLookup = resolve }),
      )
      const { dispatches, restore } = spyWsDoDispatches(env)
      const wakePromise = sendWake("ch_fast_silent")
      await vi.waitFor(() => expect(releaseHiddenLookup).toBeTypeOf("function"))

      await sendActivity("running")
      await sendActivity("idle")
      releaseHiddenLookup(new Map())
      await wakePromise
      expect(dispatches.some((d) => d.body.includes(WS_EVENTS.TYPING_START))).toBe(false)
      restore()

      // (b) Concurrent in-flight TYPING_START fetch completes strictly before TYPING_STOP dispatches.
      mockResolveHiddenBotChannelKeys.mockResolvedValue(new Map())
      const eventsInOrder: string[] = []
      let releaseStartFetch!: () => void
      const origIdFromName = env.WS_DO.idFromName
      const origGet = env.WS_DO.get
      env.WS_DO.idFromName = ((name: string) => name as unknown as DurableObjectId) as typeof env.WS_DO.idFromName
      env.WS_DO.get = (() => ({
        fetch: async (req: Request) => {
          const body = await req.clone().text().catch(() => "")
          if (req.url.endsWith("/room/typing")) {
            const parsed = JSON.parse(body) as { event?: { type?: string } }
            const kind = parsed.event?.type ?? "unknown"
            eventsInOrder.push(`begin:${kind}`)
            if (kind === WS_EVENTS.TYPING_START) {
              await new Promise<void>((resolve) => { releaseStartFetch = resolve })
            }
            eventsInOrder.push(`end:${kind}`)
          }
          return new Response(JSON.stringify({ sent: 1 }), { status: 200 })
        },
      })) as unknown as typeof env.WS_DO.get
      try {
        const startWakeP = sendWake("ch_serial")
        await vi.waitFor(() => expect(releaseStartFetch).toBeTypeOf("function"))
        await sendActivity("running")
        const stopActivityP = sendActivity("idle")
        // Give stop a tick to hit the chain — it must wait for start to finish.
        await new Promise((r) => setTimeout(r, 10))
        expect(eventsInOrder).toEqual([`begin:${WS_EVENTS.TYPING_START}`])
        releaseStartFetch()
        await Promise.all([startWakeP, stopActivityP])
        expect(eventsInOrder).toEqual([
          `begin:${WS_EVENTS.TYPING_START}`,
          `end:${WS_EVENTS.TYPING_START}`,
          `begin:${WS_EVENTS.TYPING_STOP}`,
          `end:${WS_EVENTS.TYPING_STOP}`,
        ])
      } finally {
        env.WS_DO.idFromName = origIdFromName
        env.WS_DO.get = origGet
      }

      // (c) Turn-2 wake re-tracks the channel cleanly even if Turn-1 stop is in flight on typingFanoutChains.
      {
        const { dispatches: cDispatches, restore: restoreC } = spyWsDoDispatches(env)
        mockResolveHiddenBotChannelKeys.mockResolvedValue(new Map())
        await sendWake("ch_turn_overlap")
        await sendActivity("running")
        cDispatches.length = 0
        await sendActivity("idle")
        await sendWake("ch_turn_overlap")
        const types = cDispatches
          .filter((d) => d.url.endsWith("/room/typing"))
          .map((d) => (JSON.parse(d.body) as { event?: { type?: string } }).event?.type)
        expect(types).toEqual([WS_EVENTS.TYPING_STOP, WS_EVENTS.TYPING_START])
        restoreC()
      }

      // (d) P2-1 (both halves): lastReadyReconcile fences stale in-flight wake (wakeSeq <= maxWakeSeq,
      //     even when !store.bots.has(bot)) without falsely dropping a newer in-flight wake (wakeSeq > maxWakeSeq).
      {
        const wsDoCtx = makeWsDoContext(durable, env)
        const { dispatches: dDispatches, restore: restoreD } = spyWsDoDispatches(env)
        // Half 1: bot_stale not in store.bots yet; wakeSeq <= maxWakeSeq resolves after ready reconcile -> suppressed!
        let releaseStale!: (val: Map<string, string | null>) => void
        mockResolveHiddenBotChannelKeys.mockImplementationOnce(
          () => new Promise<Map<string, string | null>>((resolve) => { releaseStale = resolve }),
        )
        const staleWakeP = broadcastWakeTyping(wsDoCtx, [
          { type: "agent:wake", agentId: "bot_stale", unreadNotice: { channelId: "ch_stale_inflight" } },
        ])
        await vi.waitFor(() => expect(releaseStale).toBeTypeOf("function"))
        const staleReadySeq = getWakeTypingSeq((durable as unknown as { ctx: DurableObjectState }).ctx)
        await reconcileWakeTypingFromReady(wsDoCtx, {
          runningAgents: [],
          runningMainAgents: [],
          maxWakeSeq: staleReadySeq,
        })
        releaseStale(new Map())
        await staleWakeP
        expect(dDispatches.some((d) => d.body.includes("ch_stale_inflight"))).toBe(false)

        // Half 2: bot_newer has ch_old (<= readySeq); ch_newer (> readySeq) is in-flight during ready reconcile ->
        // ch_old receives TYPING_STOP while ch_newer is NOT dropped and still emits TYPING_START!
        dDispatches.length = 0
        mockResolveHiddenBotChannelKeys.mockResolvedValueOnce(new Map())
        await broadcastWakeTyping(wsDoCtx, [
          { type: "agent:wake", agentId: "bot_newer", unreadNotice: { channelId: "ch_old_tracked" } },
        ])
        const newerReadySeq = getWakeTypingSeq((durable as unknown as { ctx: DurableObjectState }).ctx)
        dDispatches.length = 0
        let releaseNewer!: (val: Map<string, string | null>) => void
        mockResolveHiddenBotChannelKeys.mockImplementationOnce(
          () => new Promise<Map<string, string | null>>((resolve) => { releaseNewer = resolve }),
        )
        const newerWakeP = broadcastWakeTyping(wsDoCtx, [
          { type: "agent:wake", agentId: "bot_newer", unreadNotice: { channelId: "ch_newer_inflight" } },
        ])
        await vi.waitFor(() => expect(releaseNewer).toBeTypeOf("function"))
        await reconcileWakeTypingFromReady(wsDoCtx, {
          runningAgents: [],
          runningMainAgents: [],
          maxWakeSeq: newerReadySeq,
        })
        releaseNewer(new Map())
        await newerWakeP
        const newerEvents = dDispatches
          .filter((d) => d.url.endsWith("/room/typing"))
          .map((d) => (JSON.parse(d.body) as { event?: { type?: string; channelId?: string } }).event)
        expect(newerEvents).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.TYPING_STOP,
          channelId: "ch_old_tracked",
        }))
        expect(newerEvents).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.TYPING_START,
          channelId: "ch_newer_inflight",
        }))
        restoreD()
      }
    },
  )

  it(
    "P2-1: real SQLite cross-server + non-friend Group DM TYPING_START -> TYPING_STOP leaks 0 frames to non-owners",
    async () => {
      const { createMigratedDb } = await import("../../../shared/test/helpers/migrated-db")
      const realDb = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
      const migrated = createMigratedDb()
      try {
        const stamp = "2026-12-29T12:00:00.000Z"
        migrated.sqlite.exec(`
          INSERT INTO user (id, name, email, isBot, ownerUserId, deletedAt, discriminator) VALUES
            ('owner_u', 'Owner', 'owner@t.test', 0, NULL, NULL, '0001'),
            ('stranger_u', 'Stranger', 'stranger@t.test', 0, NULL, NULL, '0002'),
            ('bot_1', 'Stealth', 'bot1@t.test', 1, 'owner_u', NULL, '6011');
          INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
            ('srv_hidden', 'HiddenSrv', '2001', 'owner_u', '${stamp}'),
            ('srv_open', 'OpenSrv', '2002', 'owner_u', '${stamp}');
          INSERT INTO community_server_member (
            id, server_id, user_id, role, hide_my_bots,
            allow_bot_in_private_without_owner, bot_access_mode, joined_at
          ) VALUES
            ('sm_ho', 'srv_hidden', 'owner_u', 'owner', 1, 0, 'read_write', '${stamp}'),
            ('sm_hs', 'srv_hidden', 'stranger_u', 'member', 0, 0, 'read_write', '${stamp}'),
            ('sm_hb', 'srv_hidden', 'bot_1', 'member', 1, 0, 'read_write', '${stamp}'),
            ('sm_oo', 'srv_open', 'owner_u', 'owner', 0, 0, 'read_write', '${stamp}'),
            ('sm_os', 'srv_open', 'stranger_u', 'member', 0, 0, 'read_write', '${stamp}'),
            ('sm_ob', 'srv_open', 'bot_1', 'member', 0, 0, 'read_write', '${stamp}');
          INSERT INTO community_channel (
            id, server_id, name, type, posting_policy, bot_default_permission,
            last_seq, last_visible_seq, created_at
          ) VALUES
            ('ch_hidden_srv', 'srv_hidden', 'secret', 'text', 'everyone', 'write', 1, 1, '${stamp}'),
            ('ch_open_srv', 'srv_open', 'public', 'text', 'everyone', 'write', 1, 1, '${stamp}'),
            ('gdm_nonfriend', NULL, 'Mixed', 'group_dm', 'everyone', 'write', 1, 1, '${stamp}'),
            ('gdm_no_owner', NULL, 'NoOwner', 'group_dm', 'everyone', 'write', 1, 1, '${stamp}');
          INSERT INTO community_channel_member (channel_id, user_id, added_at) VALUES
            ('gdm_nonfriend', 'owner_u', '${stamp}'),
            ('gdm_nonfriend', 'bot_1', '${stamp}'),
            ('gdm_nonfriend', 'stranger_u', '${stamp}'),
            ('gdm_no_owner', 'bot_1', '${stamp}'),
            ('gdm_no_owner', 'stranger_u', '${stamp}');
        `)
        mockResolveHiddenBotChannelKeys.mockImplementation(
          async (_db: unknown, pairs: readonly { botId: string; channelId: string }[]) =>
            realDb.queries.communityUserProfile.resolveHiddenBotChannelKeys(migrated.db, pairs),
        )

        const { durable, env, store, machineWs } = createMachineDo()
        store.set("community-machine-identity", {
          userId: "owner_u",
          machineId: "m-1",
          credentialHash: "hash-p21",
        })
        store.set("community-machine-handle", { userId: "owner_u", machineId: "m-1" })
        mockGetBotBinding.mockResolvedValue({ machineId: "m-1", runtime: "claude", isActive: true } as never)
        mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
        const { dispatches, restore } = spyWsDoDispatches(env)
        try {
          const sendWake = (channelId: string) =>
            durable.fetch(new Request("http://internal/forward-agent-wake", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(makeStealthWakeCmd(channelId)),
            }))
          const assertRoutedTyping = (kind: typeof WS_EVENTS.TYPING_START | typeof WS_EVENTS.TYPING_STOP) => {
            const matching = dispatches.filter((d) => d.body.includes(kind))
            expect(matching.some((d) => d.doName === "room:channel:ch_open_srv")).toBe(true)
            expect(matching.some((d) => d.doName === "room:channel:ch_hidden_srv")).toBe(false)
            expect(matching.some((d) => d.doName === "room:channel:gdm_nonfriend")).toBe(false)
            expect(matching.some((d) => d.doName === "room:channel:gdm_no_owner")).toBe(false)
            expect(matching.some((d) => d.doName === "user:stranger_u")).toBe(false)
            expect(matching.some((d) => d.body.includes("gdm_no_owner"))).toBe(false)
            const ownerChannels = matching
              .filter((d) => d.doName === "user:owner_u" && d.url === "http://internal/community-broadcast")
              .map((d) => (JSON.parse(d.body) as { channelId?: string }).channelId)
              .sort()
            expect(ownerChannels).toEqual(["ch_hidden_srv", "gdm_nonfriend"])
          }

          await sendWake("ch_hidden_srv")
          await sendWake("ch_open_srv")
          await sendWake("gdm_nonfriend")
          await sendWake("gdm_no_owner")
          assertRoutedTyping(WS_EVENTS.TYPING_START)

          await durable.webSocketMessage(
            machineWs as never,
            JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running", mainState: "running" }),
          )
          dispatches.length = 0
          await durable.webSocketMessage(
            machineWs as never,
            JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "idle", mainState: "idle" }),
          )
          assertRoutedTyping(WS_EVENTS.TYPING_STOP)

          // P2-1 (R2 cached-route SSOT): even AFTER real softDeleteBot removes memberships/bindings in SQLite,
          // bot:removed and force-close deliver TYPING_STOP via cached channel_room / owner_unicast routes with 0 D1 calls!
          await sendWake("ch_hidden_srv")
          await sendWake("ch_open_srv")
          await sendWake("gdm_nonfriend")
          await sendWake("gdm_no_owner")
          dispatches.length = 0
          const deleted = await realDb.queries.communityBot.softDeleteBot(migrated.db, "bot_1", "owner_u")
          expect(deleted).toBe(true)
          mockResolveHiddenBotChannelKeys.mockClear()
          await durable.fetch(new Request("http://internal/push", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "bot:removed", botId: "bot_1", reason: "deleted" }),
          }))
          expect(mockResolveHiddenBotChannelKeys).not.toHaveBeenCalled()
          assertRoutedTyping(WS_EVENTS.TYPING_STOP)

          // Same guarantee for /force-close (machine deletion) after real softDeleteBot of a second bot!
          migrated.sqlite.exec(`
            INSERT INTO user (id, name, email, isBot, ownerUserId, deletedAt, discriminator) VALUES
              ('bot_2', 'Stealth2', 'bot2@t.test', 1, 'owner_u', NULL, '6012');
            INSERT INTO community_server_member (
              id, server_id, user_id, role, hide_my_bots,
              allow_bot_in_private_without_owner, bot_access_mode, joined_at
            ) VALUES
              ('sm_hb2', 'srv_hidden', 'bot_2', 'member', 1, 0, 'read_write', '${stamp}'),
              ('sm_ob2', 'srv_open', 'bot_2', 'member', 0, 0, 'read_write', '${stamp}');
          `)
          const sendWake2 = (channelId: string) =>
            durable.fetch(new Request("http://internal/forward-agent-wake", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                type: "agent:wake",
                agentId: "bot_2",
                config: { agentName: "Stealth2", agentHandle: "@Stealth2#6012" },
                unreadNotice: { channelId },
              }),
            }))
          await sendWake2("ch_hidden_srv")
          await sendWake2("ch_open_srv")
          dispatches.length = 0
          expect(await realDb.queries.communityBot.softDeleteBot(migrated.db, "bot_2", "owner_u")).toBe(true)
          mockResolveHiddenBotChannelKeys.mockClear()
          await durable.fetch(new Request("http://internal/force-close", { method: "POST" }))
          expect(mockResolveHiddenBotChannelKeys).not.toHaveBeenCalled()
          const fcStops = dispatches.filter((d) => d.body.includes(WS_EVENTS.TYPING_STOP))
          expect(fcStops.some((d) => d.doName === "room:channel:ch_open_srv" && d.body.includes("bot_2"))).toBe(true)
          expect(fcStops.some((d) => d.doName === "room:channel:ch_hidden_srv")).toBe(false)
          expect(fcStops.some((d) =>
            d.doName === "user:owner_u" && d.body.includes("ch_hidden_srv") && d.body.includes("bot_2"),
          )).toBe(true)
        } finally {
          restore()
        }
      } finally {
        migrated.sqlite.close()
      }
    },
  )
})
