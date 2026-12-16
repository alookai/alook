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
import { broadcastToAudience, sendPresenceSnapshot } from "./presence-typing"

describe("Hide My Bots WS-DO security regression suite", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("suppresses bot TYPING_START in hidden server channels while keeping DMs and open server channels intact", async () => {
    const { durable, getWebSockets } = createDO()
    const machineWs = createMockWebSocket()
    machineWs.serializeAttachment({
      type: "community-machine",
      authenticated: true,
      machineId: "m-1",
      userId: "owner_u",
    })
    getWebSockets.mockReturnValue([machineWs])

    mockResolveHiddenBotChannelKeys.mockResolvedValue(new Set(["bot_1\u0000ch_hidden"]))
    mockResolveChannelRecipientUserIds.mockResolvedValue({
      channelType: "text",
      serverId: "srv_1",
      recipientUserIds: ["viewer_u"],
    })

    const commands = [
      { type: "agent:wake", agentId: "bot_1", unreadNotice: { channelId: "ch_hidden" }, launchId: "w_1" },
      { type: "agent:wake", agentId: "bot_1", unreadNotice: { channelId: "ch_dm" }, launchId: "w_2" },
    ]
    const res = await durable.fetch(
      new Request("http://internal/forward-agent-wake-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commands }),
      }),
    )
    expect(res.status).toBe(200)

    const typingCalls = mockStubFetch.mock.calls.filter(([req]) => {
      const url = typeof req === "string" ? req : (req as Request).url
      return url.includes("/deliver") || url.includes("/room/") || url.includes("/broadcast")
    })
    const bodies = await Promise.all(
      typingCalls.map(async ([req]) => (req instanceof Request ? await req.clone().text() : "")),
    )
    const serialized = bodies.join("\n")
    expect(serialized).not.toContain("ch_hidden")
    expect(serialized).toContain("ch_dm")
    expect(serialized).toContain(WS_EVENTS.TYPING_START)
    // Group 2 (P0-3): TYPING_START NEVER leaks isBot: true to browsers (even in DMs / group_dms)!
    expect(serialized).not.toContain('"isBot":true')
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

    mockResolveHiddenBotChannelKeys.mockResolvedValue(new Set())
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

    await broadcastToAudience(
      {
        env,
        ctx: (durable as unknown as { ctx: never }).ctx,
        log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        subrequestBatchSize: 10,
      } as never,
      "bot_1",
      {
        type: WS_EVENTS.STATUS_UPDATE,
        userId: "bot_1",
        statusEmoji: "⚡",
        statusText: "Working on it",
        isBot: true,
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

    await broadcastToAudience(
      {
        env,
        ctx: (durable as unknown as { ctx: never }).ctx,
        log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        subrequestBatchSize: 10,
      } as never,
      "bot_1",
      {
        type: WS_EVENTS.STATUS_UPDATE,
        userId: "bot_1",
        statusEmoji: "⚡",
        statusText: "Working on it",
        isBot: true,
      },
      { ownerUserId: "owner_only_u" },
    )

    expect(targetedDoNames.some((n) => n.includes("owner_only_u"))).toBe(true)
    expect(targetedDoNames.some((n) => n.includes("unfriended_dm_peer_u"))).toBe(false)
    expect(targetedDoNames.some((n) => n.includes("gdm_stranger_u"))).toBe(false)
    expect(sentPayloads.length).toBeGreaterThan(0)
    expect(JSON.stringify(sentPayloads)).not.toContain('"isBot"')
    expect(JSON.stringify(sentPayloads)).not.toContain('"ownerUserId"')
  })

  it("P1-Sec-2: broadcastWakeTyping suppresses TYPING_START in Group DM and Group DM side-thread when marked hidden", async () => {
    const { durable, env } = createDO()
    mockResolveHiddenBotChannelKeys.mockResolvedValue(
      new Set(["bot_1\u0000gdm_mixed", "bot_1\u0000gdm_thread"]),
    )
    const sentChannelRooms: string[] = []
    const origIdFromName = env.WS_DO.idFromName
    env.WS_DO.idFromName = ((name: string) => {
      sentChannelRooms.push(name)
      return origIdFromName(name)
    }) as typeof env.WS_DO.idFromName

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
          unreadNotice: { channelId: "gdm_mixed" },
        },
        {
          type: "agent:wake",
          agentId: "bot_1",
          config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
          unreadNotice: { channelId: "gdm_thread" },
        },
        {
          type: "agent:wake",
          agentId: "bot_1",
          config: { agentName: "Stealth", agentHandle: "@Stealth#6011" },
          unreadNotice: { channelId: "dm_owner" },
        },
      ],
    )

    expect(sentChannelRooms.some((r) => r.includes("gdm_mixed"))).toBe(false)
    expect(sentChannelRooms.some((r) => r.includes("gdm_thread"))).toBe(false)
    expect(sentChannelRooms.some((r) => r.includes("dm_owner"))).toBe(true)
  })
})
