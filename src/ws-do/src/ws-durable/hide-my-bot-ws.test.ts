import { WS_EVENTS } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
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
import { broadcastBotStatusUpdate, filterPresenceSnapshotBots } from "./ws-actor-egress"

describe("Hide My Bots WS-DO security regression suite", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("suppresses channelRoom TYPING_START in hidden server channels and unicasts ONLY to owner when readable, keeping DMs and open servers on channelRoom", async () => {
    const { durable, env, getWebSockets } = createDO()
    const machineWs = createMockWebSocket()
    machineWs.serializeAttachment({
      type: "community-machine",
      authenticated: true,
      machineId: "m-1",
      userId: "owner_u",
    })
    getWebSockets.mockReturnValue([machineWs])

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

    const dispatches: Array<{ doName: string; url: string; body: string }> = []
    const origIdFromName = env.WS_DO.idFromName
    env.WS_DO.idFromName = ((name: string) => name as unknown as DurableObjectId) as typeof env.WS_DO.idFromName
    env.WS_DO.get = ((id: unknown) => ({
      fetch: async (req: Request) => {
        const body = await req.clone().text().catch(() => "")
        dispatches.push({ doName: String(id), url: req.url, body })
        return new Response(JSON.stringify({ sent: 1 }), { status: 200 })
      },
    })) as typeof env.WS_DO.get

    const commands = [
      {
        type: "agent:wake",
        agentId: "bot_1",
        config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
        unreadNotice: { channelId: "ch_hidden_owner_readable" },
        launchId: "w_1",
      },
      {
        type: "agent:wake",
        agentId: "bot_1",
        config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
        unreadNotice: { channelId: "ch_hidden_unattended" },
        launchId: "w_2",
      },
      {
        type: "agent:wake",
        agentId: "bot_1",
        config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
        unreadNotice: { channelId: "ch_dm" },
        launchId: "w_3",
      },
      {
        type: "agent:wake",
        agentId: "bot_1",
        config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
        unreadNotice: { channelId: "ch_open" },
        launchId: "w_4",
      },
    ]
    const res = await durable.fetch(
      new Request("http://internal/forward-agent-wake-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commands }),
      }),
    )
    expect(res.status).toBe(200)
    env.WS_DO.idFromName = origIdFromName

    // 1. Hidden server channel where owner IS readable: 0 channelRoom frames, 1 owner unicast frame!
    expect(dispatches.filter((d) => d.doName === "room:channel:ch_hidden_owner_readable")).toEqual([])
    const ownerUnicasts = dispatches.filter((d) => d.doName === "user:owner_u")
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
    expect(dispatches.some((d) => d.body.includes("ch_hidden_unattended"))).toBe(false)
    expect(dispatches.some((d) => d.doName === "room:channel:ch_hidden_unattended")).toBe(false)

    // 3. Visible channels (1:1 DM + open server with hide_my_bots = 0): broadcast to channelRoom as before.
    expect(dispatches.some((d) => d.doName === "room:channel:ch_dm" && d.url.endsWith("/room/typing"))).toBe(true)
    expect(dispatches.some((d) => d.doName === "room:channel:ch_open" && d.url.endsWith("/room/typing"))).toBe(true)

    // Group 2 (P0-3): TYPING_START NEVER leaks isBot: true to browsers (even in DMs / group_dms / owner unicast)!
    expect(dispatches.map((d) => d.body).join("\n")).not.toContain('"isBot"')
  })

  it("P0-3: broadcastWakeTyping in group_dm never emits isBot: true on TYPING_START", async () => {
    const { durable, getWebSockets } = createDO()
    const machineWs = createMockWebSocket()
    machineWs.serializeAttachment({
      type: "community-machine",
      authenticated: true,
      machineId: "m-1",
      userId: "owner_u",
    })
    getWebSockets.mockReturnValue([machineWs])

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

    await sendPresenceSnapshot(
      {
        env,
        ctx: (durable as unknown as { ctx: never }).ctx,
        log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        subrequestBatchSize: 10,
      } as never,
      ws as unknown as WebSocket,
      "viewer_u",
    )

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

    const targetedDoNames: string[] = []
    const sentPayloads: Array<Record<string, unknown>> = []
    const origIdFromName = env.WS_DO.idFromName
    env.WS_DO.idFromName = ((name: string) => {
      targetedDoNames.push(name)
      return origIdFromName(name)
    }) as typeof env.WS_DO.idFromName
    const origGet = env.WS_DO.get
    env.WS_DO.get = ((id: unknown) => {
      const stub = origGet(id as never)
      return {
        fetch: async (req: Request) => {
          const text = await req.clone().text().catch(() => "")
          if (text) sentPayloads.push(JSON.parse(text) as Record<string, unknown>)
          return stub.fetch(req)
        },
      }
    }) as typeof env.WS_DO.get

    await broadcastBotStatusUpdate(
      {
        env,
        ctx: (durable as unknown as { ctx: never }).ctx,
        log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        subrequestBatchSize: 10,
      } as never,
      "bot_1",
      {
        statusEmoji: "⚡",
        statusText: "Working on it",
      },
    )

    expect(mockListVisibleServerIdsForBot).toHaveBeenCalledTimes(1)
    expect(targetedDoNames.some((n) => n.includes("srv_hidden"))).toBe(false)
    expect(targetedDoNames.some((n) => n.includes("srv_open"))).toBe(true)
    expect(targetedDoNames.some((n) => n.includes("gdm_stranger_u"))).toBe(false)
    expect(targetedDoNames.some((n) => n.includes("unfriended_dm_peer_u"))).toBe(false)
    expect(targetedDoNames.some((n) => n.includes("friend_u"))).toBe(true)
    expect(targetedDoNames.some((n) => n.includes("owner_u"))).toBe(true)
    // P2-1: Outbound browser STATUS_UPDATE frames MUST strip literal `isBot`!
    expect(sentPayloads.length).toBeGreaterThan(0)
    expect(JSON.stringify(sentPayloads)).not.toContain('"isBot"')
  })

  it("Maia R4 P1-1: bot owner receives live STATUS_UPDATE (with isBot and ownerUserId stripped) even with 0 visible servers and 0 friends", async () => {
    const { durable, env } = createDO()
    mockListVisibleServerIdsForBot.mockResolvedValue([])
    mockGetFriendUserIds.mockResolvedValue([])
    mockListDmPeerUserIds.mockResolvedValue(["unfriended_dm_peer_u"])
    mockListGroupDmPeerUserIds.mockResolvedValue(["gdm_stranger_u"])

    const targetedDoNames: string[] = []
    const sentPayloads: Array<Record<string, unknown>> = []
    const origIdFromName = env.WS_DO.idFromName
    env.WS_DO.idFromName = ((name: string) => {
      targetedDoNames.push(name)
      return origIdFromName(name)
    }) as typeof env.WS_DO.idFromName
    const origGet = env.WS_DO.get
    env.WS_DO.get = ((id: unknown) => {
      const stub = origGet(id as never)
      return {
        fetch: async (req: Request) => {
          const text = await req.clone().text().catch(() => "")
          if (text) sentPayloads.push(JSON.parse(text) as Record<string, unknown>)
          return stub.fetch(req)
        },
      }
    }) as typeof env.WS_DO.get

    await broadcastBotStatusUpdate(
      {
        env,
        ctx: (durable as unknown as { ctx: never }).ctx,
        log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        subrequestBatchSize: 10,
      } as never,
      "bot_1",
      {
        statusEmoji: "⚡",
        statusText: "Working on it",
      },
      "owner_only_u",
    )

    expect(targetedDoNames.some((n) => n.includes("owner_only_u"))).toBe(true)
    expect(targetedDoNames.some((n) => n.includes("unfriended_dm_peer_u"))).toBe(false)
    expect(targetedDoNames.some((n) => n.includes("gdm_stranger_u"))).toBe(false)
    expect(sentPayloads.length).toBeGreaterThan(0)
    expect(JSON.stringify(sentPayloads)).not.toContain('"isBot"')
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
    const dispatches: Array<{ doName: string; url: string; body: string }> = []
    env.WS_DO.idFromName = ((name: string) => name as unknown as DurableObjectId) as typeof env.WS_DO.idFromName
    env.WS_DO.get = ((id: unknown) => ({
      fetch: async (req: Request) => {
        const body = await req.clone().text().catch(() => "")
        dispatches.push({ doName: String(id), url: req.url, body })
        return new Response(JSON.stringify({ sent: 1 }), { status: 200 })
      },
    })) as typeof env.WS_DO.get

    await broadcastWakeTyping(
      {
        env,
        ctx: (durable as unknown as { ctx: never }).ctx,
        log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        subrequestBatchSize: 10,
      } as never,
      [
        {
          type: "agent:wake",
          agentId: "bot_1",
          config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
          unreadNotice: { channelId: "gdm_mixed_with_owner" },
        },
        {
          type: "agent:wake",
          agentId: "bot_1",
          config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
          unreadNotice: { channelId: "gdm_thread_with_owner" },
        },
        {
          type: "agent:wake",
          agentId: "bot_1",
          config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
          unreadNotice: { channelId: "gdm_without_owner" },
        },
        {
          type: "agent:wake",
          agentId: "bot_1",
          config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
          unreadNotice: { channelId: "dm_owner" },
        },
      ],
    )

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
})
