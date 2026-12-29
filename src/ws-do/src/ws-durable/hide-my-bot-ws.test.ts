import { WS_EVENTS } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockWebSocket } from "../__mocks__/cf"
import {
  cleanupHarness,
  createDO,
  mockGetBotPresenceStates,
  mockGetFriendUserIds,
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
import { broadcastWakeTyping } from "./machine-control"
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

  it("Maia R4 P1-1: bot owner receives live STATUS_UPDATE (with isBot: true and ownerUserId stripped) even with 0 visible servers and 0 friends", async () => {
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
})
