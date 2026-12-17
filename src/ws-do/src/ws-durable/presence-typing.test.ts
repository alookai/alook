import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockWebSocket } from "../__mocks__/cf"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import {
  cleanupHarness,
  createDO,
  flushAsyncWork,
  mockD1WithSession,
  mockCanUserWriteChannel,
  mockGetChannelForMember,
  mockGetChannelType,
  mockGetCoMemberUserIds,
  mockGetDMPeer,
  mockGetMember,
  mockIsBlocked,
  mockIsThreadParticipant,
  mockAreFriends,
  mockGetFriendUserIds,
  mockGetBotPresenceStates,
  mockGetUserInternal,
  mockGetValidSessionWithIdentity,
  mockIsBotOnline,
  mockListActiveBotIdsForOwner,
  mockListBotsForMachine,
  mockListChannelMemberUserIds,
  mockListGroupDmPeerUserIds,
  mockListMembers,
  mockListReadableChannelsForUser,
  mockListServerIdsForUser,
  mockListThreadParticipantUserIds,
  mockLogWarn,
  mockResolveScopeMemberUserIds,
  mockResolveChannelRecipientUserIds,
  mockStubFetch,
  mockWithD1Retry,
  resetHarness,
  createUserSocket,
} from "./test-harness"
import { publishMachinePresence } from "./machine-presence"
import {
  broadcastPresence,
  broadcastToAudience,
  evictRevokedFocusForControlEvents,
  handleClientFocusSet,
  sendPresenceSnapshot,
} from "./presence-typing"
import { ChannelAccessCache } from "./channel-access-cache"
import { createScopeRoomState } from "./scope-room"
import { BUSINESS_SCHEMA_VERSION, createLogger, TYPING_INDICATOR_THROTTLE_MS } from "@alook/shared"

function createPresenceDomain() {
  const { ctx, env } = createDO()
  return { env, context: {
    ctx, env, log: createLogger({ service: "presence-test" }),
    typingDedup: new Map<string, Map<string, number>>(),
    typingFanoutChains: new Map<string, Promise<void>>(),
    typingDedupMs: TYPING_INDICATOR_THROTTLE_MS, subrequestBatchSize: 40,
    channelAccessCache: new ChannelAccessCache(),
    scopeRoom: createScopeRoomState(),
  } }
}

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  describe("fetch — broadcast", () => {
    it("sends message to all authenticated connections", async () => {
      const { durable, ctx } = createDO()

      // Set up two WebSockets: one authenticated, one not
      const wsAuth = createMockWebSocket()
      wsAuth.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "u1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const wsUnauth = createMockWebSocket()
      wsUnauth.serializeAttachment({ type: "user", userId: "", authenticated: false })
        ; (ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([wsAuth, wsUnauth])

      const req = new Request("http://internal/broadcast", {
        method: "POST",
        headers: { [INTERNAL_USER_TARGET_HEADER]: "u1" },
        body: JSON.stringify({ type: "runtime.status", daemonId: "d1", workspaceId: "w1", status: "online" }),
      })

      const res = await durable.fetch(req)

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 1 })
      expect(wsAuth.send).toHaveBeenCalledWith(
        JSON.stringify({ type: "runtime.status", daemonId: "d1", workspaceId: "w1", status: "online" })
      )
      expect(wsUnauth.send).not.toHaveBeenCalled()
    })

    it("returns sent: 0 when no connections exist", async () => {
      const { durable, ctx } = createDO()
        ; (ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([])

      const req = new Request("http://internal/broadcast", {
        method: "POST",
        headers: { [INTERNAL_USER_TARGET_HEADER]: "u1" },
        body: '{"type":"test"}',
      })

      const res = await durable.fetch(req)

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 0 })
    })

    it("skips connections that throw on send (already closed)", async () => {
      const { durable, ctx } = createDO()

      const wsOpen = createMockWebSocket(WebSocket.OPEN)
      wsOpen.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "u1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const wsClosed = createMockWebSocket(WebSocket.CLOSED)
      wsClosed.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "u1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      wsClosed.send.mockImplementation(() => { throw new Error("Connection closed") })
        ; (ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([wsOpen, wsClosed])

      const req = new Request("http://internal/broadcast", {
        method: "POST",
        headers: { [INTERNAL_USER_TARGET_HEADER]: "u1" },
        body: '{"type":"test"}',
      })

      const res = await durable.fetch(req)

      expect(wsOpen.send).toHaveBeenCalled()
      expect(wsClosed.send).toHaveBeenCalled()
      expect(await res.json()).toEqual({ sent: 1 })
    })

    it("sweeps an authenticated historical mismatch before sending", async () => {
      const { durable, ctx } = createDO()
      const attacker = createMockWebSocket()
      attacker.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "attacker", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([attacker])

      const res = await durable.fetch(new Request("http://internal/broadcast", {
        method: "POST",
        headers: { [INTERNAL_USER_TARGET_HEADER]: "victim" },
        body: '{"type":"private.event"}',
      }))

      expect(await res.json()).toEqual({ sent: 0 })
      expect(attacker.send).not.toHaveBeenCalled()
      expect(attacker.deserializeAttachment()).toMatchObject({
        type: "user",
        userId: "attacker",
        authenticated: false,
      })
      expect(attacker.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(mockLogWarn).toHaveBeenCalledWith("historical user websocket target mismatch", {
        source: "broadcast",
        targetUserId: "victim",
        authenticatedUserId: "attacker",
      })

      await durable.webSocketClose(attacker as any, 1008, "Unauthorized", true)
      await flushAsyncWork()

      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("sends only to the matching user while sweeping mixed historical sockets", async () => {
      const { durable, ctx } = createDO()
      const victim = createMockWebSocket()
      victim.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "victim", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const attacker = createMockWebSocket()
      attacker.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "attacker", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([attacker, victim])

      const res = await durable.fetch(new Request("http://internal/broadcast", {
        method: "POST",
        headers: { [INTERNAL_USER_TARGET_HEADER]: "victim" },
        body: '{"type":"private.event"}',
      }))

      expect(await res.json()).toEqual({ sent: 1 })
      expect(victim.send).toHaveBeenCalledWith('{"type":"private.event"}')
      expect(victim.close).not.toHaveBeenCalled()
      expect(attacker.send).not.toHaveBeenCalled()
      expect(attacker.close).toHaveBeenCalledWith(1008, "Unauthorized")
    })

    it("keeps markerless daemon broadcasts working", async () => {
      const { durable, ctx } = createDO()
      const daemon = createMockWebSocket()
      daemon.serializeAttachment({
        type: "daemon",
        daemonId: "daemon-1",
        userId: "owner-1",
        authenticated: true,
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([daemon])

      const res = await durable.fetch(new Request("http://internal/broadcast", {
        method: "POST",
        body: '{"type":"command"}',
      }))

      expect(await res.json()).toEqual({ sent: 1 })
      expect(daemon.send).toHaveBeenCalledWith('{"type":"command"}')
      expect(daemon.close).not.toHaveBeenCalled()
    })
  })

  describe("fetch — /check-user-online (memory-only, keyed by ?userId=)", () => {
    it("answers strictly from in-memory authenticated sockets without touching D1", async () => {
      const { durable, ctx } = createDO()
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([])

      const res = await durable.fetch(new Request("http://internal/check-user-online?userId=bot-1"))

      expect(await res.json()).toEqual({ online: false })
      expect(mockGetUserInternal).not.toHaveBeenCalled()
      expect(mockIsBotOnline).not.toHaveBeenCalled()
    })

    it("answers false when no authenticated socket exists", async () => {
      const { durable } = createDO()

      const res = await durable.fetch(new Request("http://internal/check-user-online?userId=bot-1"))

      expect(await res.json()).toEqual({ online: false })
    })

    it("returns online: true for a matching authenticated socket with zero D1 reads", async () => {
      const { durable, ctx } = createDO()
      const wsAuth = createMockWebSocket()
      wsAuth.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "human-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([wsAuth])

      const res = await durable.fetch(new Request("http://internal/check-user-online?userId=human-1"))

      expect(await res.json()).toEqual({ online: true })
      expect(mockGetUserInternal).not.toHaveBeenCalled()
      expect(mockIsBotOnline).not.toHaveBeenCalled()
    })

    it("fails closed and sweeps user sockets when userId is missing entirely", async () => {
      const { durable, ctx } = createDO()
      const wsAuth = createMockWebSocket()
      wsAuth.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "u1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([wsAuth])

      const res = await durable.fetch(new Request("http://internal/check-user-online"))

      expect(await res.json()).toEqual({ online: false })
      expect(wsAuth.deserializeAttachment()).toMatchObject({
        type: "user",
        userId: "u1",
        authenticated: false,
      })
      expect(wsAuth.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(mockGetUserInternal).not.toHaveBeenCalled()
    })

    it("sweeps a historical mismatch and never reports the victim online", async () => {
      const { durable, ctx } = createDO()
      const attacker = createMockWebSocket()
      attacker.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "attacker", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([attacker])

      const res = await durable.fetch(
        new Request("http://internal/check-user-online?userId=victim"),
      )

      expect(await res.json()).toEqual({ online: false })
      expect(attacker.deserializeAttachment()).toMatchObject({
        type: "user",
        userId: "attacker",
        authenticated: false,
      })
      expect(attacker.close).toHaveBeenCalledWith(1008, "Unauthorized")

      await durable.webSocketClose(attacker as any, 1008, "Unauthorized", true)
      await flushAsyncWork()

      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })
  })

  describe("presence audience — scoped server rooms + friends", () => {
    it("sendPresenceSnapshot queries direct friends without querying global co-members", async () => {
      const { context } = createPresenceDomain()
      mockGetCoMemberUserIds.mockResolvedValue(["member-a", "shared-b"])
      mockGetFriendUserIds.mockResolvedValue(["shared-b", "friend-c"])
      mockStubFetch.mockResolvedValue(
        new (globalThis.Response as any)(JSON.stringify({ online: true })),
      )
      const ws = createMockWebSocket()

      await sendPresenceSnapshot(context, ws as any, "user-1")

      const snapshotFrame = JSON.parse(ws.send.mock.calls[0]![0] as string) as {
        type: string
        onlineUserIds: string[]
      }
      expect(new Set(snapshotFrame.onlineUserIds)).toEqual(new Set(["shared-b", "friend-c"]))
      expect(snapshotFrame.onlineUserIds).toHaveLength(2)
      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockGetFriendUserIds).toHaveBeenCalledWith({}, "user-1")
    })

    it("sendPresenceSnapshot no-ops when the user has no friends or group_dm peers", async () => {
      const { context } = createPresenceDomain()
      mockGetFriendUserIds.mockResolvedValue([])
      const ws = createMockWebSocket()

      await sendPresenceSnapshot(context, ws as any, "user-1")

      expect(ws.send).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("broadcastPresence fans out to a friend who shares no server", async () => {
      const { context, env } = createPresenceDomain()
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue(["friend-c"])
      mockStubFetch.mockClear()

      await broadcastPresence(context, "user-1", true)

      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:friend-c")
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
      const [req] = mockStubFetch.mock.calls[0] as [Request]
      expect(req.url).toBe("http://internal/community-broadcast")
    })

    it("broadcastPresence no-ops (no fetches) when servers and friends are both empty", async () => {
      const { context } = createPresenceDomain()
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue([])
      mockStubFetch.mockClear()

      await broadcastPresence(context, "user-1", true)

      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("sendPresenceSnapshot reports online friends in a single batched snapshot frame", async () => {
      const { context } = createPresenceDomain()
      mockGetFriendUserIds.mockResolvedValue(["friend-c"])
      mockStubFetch.mockResolvedValue(
        new (globalThis.Response as any)(JSON.stringify({ online: true })),
      )
      const ws = createMockWebSocket()

      await sendPresenceSnapshot(context, ws as any, "user-1")

      expect(ws.send).toHaveBeenCalledWith(
        JSON.stringify({
          type: "community:presence.snapshot",
          onlineUserIds: ["friend-c"],
          scope: "direct",
          scopeUserIds: [],
          botStatuses: [],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )
    })

    it("direct PRESENCE_SNAPSHOT puts only botUserIds in scopeUserIds and fails open when D1 bot lookup rejects", async () => {
      const { context } = createPresenceDomain()
      mockGetFriendUserIds.mockResolvedValue(["human-friend-1", "human-friend-2"])
      mockListActiveBotIdsForOwner.mockResolvedValueOnce(["bot-owned-1", "bot-owned-2"])
      mockGetBotPresenceStates.mockResolvedValueOnce({
        botUserIds: new Set(["bot-owned-1", "bot-owned-2"]),
        onlineBotUserIds: new Set(["bot-owned-1"]),
        botStatuses: [{ userId: "bot-owned-1", statusEmoji: "⚡", statusText: "Working on it" }],
      })
      mockStubFetch.mockResolvedValue(
        new (globalThis.Response as any)(JSON.stringify({ online: true })),
      )
      const ws = createMockWebSocket()

      await sendPresenceSnapshot(context, ws as any, "user-1")

      const scopedFrame = JSON.parse(ws.send.mock.calls[0]![0] as string) as Record<string, unknown>
      expect(scopedFrame).toMatchObject({
        type: "community:presence.snapshot",
        scope: "direct",
        scopeUserIds: ["bot-owned-1", "bot-owned-2"],
        botStatuses: [{ userId: "bot-owned-1", statusEmoji: "⚡", statusText: "Working on it" }],
      })
      expect(new Set(scopedFrame.onlineUserIds as string[])).toEqual(
        new Set(["bot-owned-1", "human-friend-1", "human-friend-2"]),
      )

      // Transient D1 failure -> fail open with unscoped onlineUserIds only (no scope / scopeUserIds / botStatuses).
      ws.send.mockClear()
      mockListActiveBotIdsForOwner.mockResolvedValueOnce(["bot-owned-1"])
      mockGetBotPresenceStates.mockRejectedValueOnce(new Error("D1_ERROR: transient"))
      await sendPresenceSnapshot(context, ws as any, "user-1")

      const degradedFrame = JSON.parse(ws.send.mock.calls[0]![0] as string) as Record<string, unknown>
      expect(degradedFrame.type).toBe("community:presence.snapshot")
      expect(degradedFrame).not.toHaveProperty("scope")
      expect(degradedFrame).not.toHaveProperty("scopeUserIds")
      expect(degradedFrame).not.toHaveProperty("botStatuses")
      expect(new Set(degradedFrame.onlineUserIds as string[])).toEqual(
        new Set(["human-friend-1", "human-friend-2", "bot-owned-1"]),
      )
    })

    it("includes group_dm peers in direct presence snapshots and live broadcasts (deduped, self excluded)", async () => {
      const { context, env } = createPresenceDomain()
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockListGroupDmPeerUserIds.mockResolvedValue(["group-peer-1", "friend-1", "user-1"])
      mockListServerIdsForUser.mockResolvedValue([])

      mockStubFetch.mockResolvedValue(
        new (globalThis.Response as any)(JSON.stringify({ online: true })),
      )
      const ws = createMockWebSocket()
      await sendPresenceSnapshot(context, ws as any, "user-1")
      const snapshotFrame = JSON.parse(ws.send.mock.calls[0]![0] as string) as {
        type: string
        onlineUserIds: string[]
      }
      expect(snapshotFrame.type).toBe("community:presence.snapshot")
      expect(snapshotFrame.onlineUserIds.sort()).toEqual(["friend-1", "group-peer-1"])

      mockStubFetch.mockClear()
      ;(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mockClear()
      await broadcastPresence(context, "user-1", true)
      expect(env.WS_DO.idFromName).toHaveBeenCalledTimes(2)
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:group-peer-1")
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:friend-1")
      expect(env.WS_DO.idFromName).not.toHaveBeenCalledWith("user:user-1")
    })

    it("delivers Bot STATUS_UPDATE Running/Idle flips to non-friend group_dm peers with no shared server", async () => {
      const { context, env } = createPresenceDomain()
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue([])
      mockListGroupDmPeerUserIds.mockResolvedValue(["non-friend-group-peer"])
      const delivered: Array<{ target: string; body: Record<string, unknown> }> = []
      ;(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mockImplementation((name: string) => name)
      ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({
        fetch: vi.fn(async (req: Request) => {
          delivered.push({ target: id, body: await req.clone().json() as Record<string, unknown> })
          return new (globalThis.Response as any)(JSON.stringify({ sent: 1 }))
        }),
      }))

      await broadcastToAudience(context, "bot-1", {
        type: "community:status.update",
        userId: "bot-1",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })
      await broadcastToAudience(context, "bot-1", {
        type: "community:status.update",
        userId: "bot-1",
        statusEmoji: null,
        statusText: "",
      })

      expect(delivered).toHaveLength(2)
      expect(delivered[0]).toEqual({
        target: "user:non-friend-group-peer",
        body: expect.objectContaining({
          type: "community:status.update",
          userId: "bot-1",
          statusEmoji: "⚡",
          statusText: "Working on it",
        }),
      })
      expect(delivered[1]).toEqual({
        target: "user:non-friend-group-peer",
        body: expect.objectContaining({
          type: "community:status.update",
          userId: "bot-1",
          statusEmoji: null,
          statusText: "",
        }),
      })
    })

    it("authentication snapshot sends only fulfilled non-stale online friend entries in one frame", async () => {
      const { durable, env } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "user-1", name: "User", discriminator: "0001" })
      mockGetFriendUserIds.mockResolvedValue(["online", "offline", "stale", "rejected"])
      ;(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mockImplementation((name: string) => name)
      ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({
        fetch: vi.fn(async (request: Request) => {
          if (request.method === "POST") {
            return new (globalThis.Response as any)(JSON.stringify({ sent: 1 }))
          }
          if (id === "user:online") {
            return new (globalThis.Response as any)(JSON.stringify({ online: true }))
          }
          if (id === "user:offline") {
            return new (globalThis.Response as any)(JSON.stringify({ online: false }))
          }
          if (id === "user:stale") {
            return new (globalThis.Response as any)(JSON.stringify({ online: false, stale: true }))
          }
          throw new Error("unreachable user DO")
        }),
      }))
      const ws = createUserSocket({ userId: "", targetUserId: "user-1", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))
      await flushAsyncWork()

      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION }))
      expect(ws.send).toHaveBeenCalledWith(
        JSON.stringify({
          type: "community:presence.snapshot",
          onlineUserIds: ["online"],
          scope: "direct",
          scopeUserIds: [],
          botStatuses: [],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )
      const sentFrames = (ws.send as ReturnType<typeof vi.fn>).mock.calls.map(([raw]) => JSON.parse(String(raw)))
      expect(sentFrames).toContainEqual({
        type: "community:bot.runtime_snapshot",
        bots: [],
        runningWorkThreads: [],
        snapshotAt: expect.any(String),
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      expect(ws.send).toHaveBeenCalledTimes(3)
    })
  })

  describe("typed machine presence and generic user delivery", () => {
    type NotifyInternals = { notifyUserDO(userId: string, payload: unknown): Promise<void> }

    /** Collects `{ url, body }` for every `mockStubFetch` call so far. */
    async function capturedRequests(): Promise<Array<{ url: string; body: string }>> {
      return Promise.all(
        mockStubFetch.mock.calls.map(async ([req]) => ({
          url: (req as Request).url,
          body: await (req as Request).clone().text(),
        }))
      )
    }

    it("fans out community:presence.update(online: true) to every bot bound to the machine, beyond the owner notify", async () => {
      const { context, env } = createPresenceDomain()
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-1", name: "Bot One", discriminator: "0001", description: "" },
        { id: "bot-2", name: "Bot Two", discriminator: "0002", description: "" },
      ])
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
      mockStubFetch.mockClear()

      await publishMachinePresence(context, "owner-1", {
        type: "community:machine.status",
        machineId: "m1",
        status: "online",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      })

      expect(mockListBotsForMachine).toHaveBeenCalledWith({}, "m1")
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:owner-1")
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:viewer-1")

      const requests = await capturedRequests()
      // 1 owner notify (raw payload) + 1 broadcastPresence fetch per bot to the shared viewer.
      expect(requests).toHaveLength(3)
      expect(requests.filter((r) => r.body.includes('"userId":"bot-1"') && r.body.includes('"online":true'))).toHaveLength(1)
      expect(requests.filter((r) => r.body.includes('"userId":"bot-2"') && r.body.includes('"online":true'))).toHaveLength(1)
      expect(requests.every((request) => request.url === "http://internal/community-broadcast")).toBe(true)
      expect(requests.every((request) => !("contractVersion" in JSON.parse(request.body)))).toBe(true)
    })

    it("broadcasts online: false for every bound bot on a machine-offline transition", async () => {
      const { context } = createPresenceDomain()
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-1", name: "Bot One", discriminator: "0001", description: "" },
      ])
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
      mockStubFetch.mockClear()

      await publishMachinePresence(context, "owner-1", {
        type: "community:machine.status",
        machineId: "m1",
        status: "offline",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      })

      const requests = await capturedRequests()
      expect(requests.some((r) => r.body.includes('"userId":"bot-1"') && r.body.includes('"online":false'))).toBe(true)
    })

    it("a machine bound to zero bots triggers no extra broadcast beyond the owner notify", async () => {
      const { context } = createPresenceDomain()
      mockListBotsForMachine.mockResolvedValue([])
      mockStubFetch.mockClear()

      await publishMachinePresence(context, "owner-1", {
        type: "community:machine.status",
        machineId: "m1",
        status: "online",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      })

      expect(mockStubFetch).toHaveBeenCalledTimes(1)
    })

    it("does not call listBotsForMachine for a payload that isn't a community:machine.status transition", async () => {
      const { durable } = createDO()
      mockStubFetch.mockClear()

      await (durable as unknown as NotifyInternals).notifyUserDO("owner-1", {
        type: "community:machine.updated",
        machine: { id: "m1" },
      })

      expect(mockListBotsForMachine).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(mockLogWarn).toHaveBeenCalledWith("community_browser_event_rejected", {
        route: "ws-do-producer",
        reason: "invalid-payload",
        type: "community:machine.updated",
      })
      expect(JSON.stringify(mockLogWarn.mock.calls)).not.toContain("owner-1")
      expect(JSON.stringify(mockLogWarn.mock.calls)).not.toContain("m1")
    })

    it("does not throw and skips the bot fan-out on a malformed/non-object payload", async () => {
      const { durable } = createDO()
      await expect(
        (durable as unknown as NotifyInternals).notifyUserDO("owner-1", "not-an-object")
      ).resolves.toBeUndefined()
      expect(mockListBotsForMachine).not.toHaveBeenCalled()
    })

    it("keeps runtime.status on the generic internal door without changing bytes", async () => {
      const { durable } = createDO()
      mockStubFetch.mockClear()
      const payload = {
        type: "runtime.status",
        daemonId: "daemon-1",
        workspaceId: "workspace-1",
        status: "online",
      }

      await (durable as unknown as NotifyInternals).notifyUserDO("owner-1", payload)

      const request = mockStubFetch.mock.calls[0][0] as Request
      expect(request.url).toBe("http://internal/broadcast")
      expect(await request.json()).toEqual(payload)
    })

    it("continues bot fanout after owner delivery fails", async () => {
      // Regression guard: the owner-notify `userStub.fetch(...)` used to
      // sit OUTSIDE the method's try/catch. A stub-fetch throw would
      // propagate through every caller's `.catch(() => {})` and skip the
      // bot fan-out entirely, contradicting the comment that claims the
      // failure would "at least be visible."
      const { context } = createPresenceDomain()
      mockStubFetch.mockClear()
      // First call is the owner notify — reject it. Subsequent calls
      // (bot fan-out per-audience-member) should still fire.
      mockStubFetch.mockRejectedValueOnce(new Error("stub unreachable"))
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-1", name: "Bot One", discriminator: "0001", description: "" },
      ])
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])

      await expect(
        publishMachinePresence(context, "owner-1", {
          type: "community:machine.status",
          machineId: "m1",
          status: "online",
          lastSeenAt: "2026-01-01T00:00:00.000Z",
        })
      ).resolves.toBeUndefined()

      // Owner notify was attempted (and failed) — bot fan-out still ran.
      expect(mockListBotsForMachine).toHaveBeenCalledWith({}, "m1")
      // Owner notify + at least one broadcastPresence fetch to viewer-1.
      expect(mockStubFetch.mock.calls.length).toBeGreaterThanOrEqual(2)
    })
  })

  describe("webSocketMessage — community typing authz and dedup", () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

    it("does nothing when a typing frame has no channelId", async () => {
      const { durable } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flush()

      expect(mockGetChannelForMember).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("deduplicates the same user and scope inside three seconds and accepts the boundary", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "channel-1", serverId: "server-1" })
      mockResolveScopeMemberUserIds.mockResolvedValue(["sender-1", "recipient-1"])
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const now = vi.spyOn(Date, "now")
      try {
        now.mockReturnValue(10_000)
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "community:typing.start", channelId: "channel-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
        )
        await flushAsyncWork()
        now.mockReturnValue(12_999)
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "community:typing.start", channelId: "channel-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
        )
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(1)
        now.mockReturnValue(13_000)
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "community:typing.start", channelId: "channel-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
        )
        await flushAsyncWork()

        expect(mockStubFetch).toHaveBeenCalledTimes(2)
      } finally {
        now.mockRestore()
      }
    })

    it("refreshes continuous typing before receiver expiry without sharing a user or scope gate", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockImplementation(async (_db, channelId: string) => ({ id: channelId, serverId: "server-1" }))
      mockResolveScopeMemberUserIds.mockResolvedValue(["recipient-1"])
      const socket = (userId: string) => {
        const ws = createMockWebSocket()
        ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId, authenticated: true, sessionId: `test-${userId}`, sessionValidUntil: Date.now() + 60_000 })
        return ws
      }
      const first = socket("sender-1"), other = socket("sender-2")
      let timestamp = 10_000
      const now = vi.spyOn(Date, "now").mockImplementation(() => timestamp)
      const deliveries: Array<{ at: number; channelId: string; userId: string }> = []
      try {
        const start = async (ws: typeof first, channelId: string) => {
          const before = mockStubFetch.mock.calls.length
          await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.start", channelId, schemaVersion: BUSINESS_SCHEMA_VERSION }))
          await flushAsyncWork()
          for (const [request] of mockStubFetch.mock.calls.slice(before)) {
            const payload = await (request as Request).json() as { event: { channelId: string; userId: string; type: string } }
            expect(payload.event.type).toBe("community:typing.start")
            deliveries.push({ at: timestamp, channelId: payload.event.channelId, userId: payload.event.userId })
          }
        }
        await start(first, "channel-1")
        await start(first, "channel-2")
        await start(other, "channel-1")
        expect(deliveries.map(({ channelId, userId }) => ({ channelId, userId }))).toEqual([
          { channelId: "channel-1", userId: "sender-1" },
          { channelId: "channel-2", userId: "sender-1" },
          { channelId: "channel-1", userId: "sender-2" },
        ])
        for (const at of [13_000, 16_000, 19_000]) {
          timestamp = at
          await start(first, "channel-1")
        }
        const main = deliveries.filter(event => event.channelId === "channel-1" && event.userId === "sender-1")
        expect(main.map(event => event.at)).toEqual([10_000, 13_000, 16_000, 19_000])
        expect(main.at(-1)!.at - main[0]!.at).toBeGreaterThan(8_000)
        for (let index = 1; index < main.length; index++) {
          expect(main[index]!.at - main[index - 1]!.at).toBeLessThan(8_000)
        }
      } finally {
        now.mockRestore()
      }
    })

    it("prunes only all-stale typing scopes after the map grows beyond two hundred", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue(null)
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      let timestamp = 100_000
      const now = vi.spyOn(Date, "now").mockImplementation(() => timestamp)
      try {
        for (let index = 0; index < 200; index++) {
          await durable.webSocketMessage(
            ws as any,
            JSON.stringify({ type: "community:typing.start", channelId: `stale-${index}`, schemaVersion: BUSINESS_SCHEMA_VERSION }),
          )
        }
        timestamp = 140_001
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "community:typing.start", channelId: "current", schemaVersion: BUSINESS_SCHEMA_VERSION }),
        )

        const typingDedup = (durable as unknown as {
          typingDedup: Map<string, Map<string, number>>
        }).typingDedup
        expect([...typingDedup.keys()]).toEqual(["current"])
        expect(typingDedup.get("current")?.get("sender-1")).toBe(140_001)
      } finally {
        now.mockRestore()
      }
    })

    it("does not fan out or broadcast when sender is not a member of the target channel", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValueOnce(null)

      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "attacker", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "chan-private", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flush()

      expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "chan-private", "attacker")
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      expect(mockListMembers).not.toHaveBeenCalled()
      expect((env.WS_DO as any).get).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("routes server-channel typing via the channel room DO without querying full membership", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValueOnce({ id: "chan-1", serverId: "server-1" })

      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "chan-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flush()

      expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "chan-1", "sender-1")
      expect(mockResolveScopeMemberUserIds).not.toHaveBeenCalled()
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      expect((env.WS_DO as any).idFromName).toHaveBeenCalledWith("room:channel:chan-1")
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
    })

    it("private channel: routes typing to the channel room DO without listing all members", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValueOnce({ id: "chan-p", serverId: "server-1" })

      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "chan-p", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flush()

      expect(mockResolveScopeMemberUserIds).not.toHaveBeenCalled()
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      expect(mockListMembers).not.toHaveBeenCalled()
      expect((env.WS_DO as any).idFromName).toHaveBeenCalledWith("room:channel:chan-p")
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
    })

    it("thread: typing checks thread participation and routes to the thread channel room DO", async () => {
      const { durable, env } = createDO()
      mockIsThreadParticipant.mockResolvedValue(true)
      mockGetChannelForMember.mockResolvedValueOnce({ id: "t-1", serverId: "server-1", type: "thread" })
      mockGetChannelType.mockResolvedValueOnce("thread")

      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "t-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flush()

      expect(mockListThreadParticipantUserIds).not.toHaveBeenCalled()
      expect(mockIsThreadParticipant).toHaveBeenCalledWith(expect.anything(), "t-1", "sender-1")
      expect(mockResolveScopeMemberUserIds).not.toHaveBeenCalled()
      expect((env.WS_DO as any).idFromName).toHaveBeenCalledWith("room:channel:t-1")
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
    })

    it("rejects repeated thread starts after leaving while preserving readable stop cleanup and later rejoin", async () => {
      const { durable } = createDO()
      mockIsThreadParticipant.mockResolvedValue(true)
      mockGetChannelForMember.mockResolvedValue({ id: "t-1", serverId: "server-1", type: "thread" })
      let clock = 10_000
      const now = vi.spyOn(Date, "now").mockImplementation(() => clock)
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const start = JSON.stringify({ type: "community:typing.start", channelId: "t-1", schemaVersion: BUSINESS_SCHEMA_VERSION })
      try {
        await durable.webSocketMessage(ws as any, start)
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(1)
        mockIsThreadParticipant.mockResolvedValue(false)
        clock += 10_000
        await durable.webSocketMessage(ws as any, start)
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(1)
        expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
        expect(mockIsThreadParticipant).toHaveBeenCalledTimes(2)
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.stop", channelId: "t-1", schemaVersion: BUSINESS_SCHEMA_VERSION }))
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(2)
        mockIsThreadParticipant.mockResolvedValue(true)
        clock += 10_000
        await durable.webSocketMessage(ws as any, start)
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(3)
        expect(mockIsThreadParticipant).toHaveBeenCalledTimes(3)
        expect(mockD1WithSession).toHaveBeenCalledWith("first-primary")
        const bodies = await Promise.all(mockStubFetch.mock.calls.map(async ([request]) => JSON.parse(await (request as Request).text())))
        expect(bodies.map((body) => body.event.type)).toEqual(["community:typing.start", "community:typing.stop", "community:typing.start"])
      } finally {
        now.mockRestore()
      }
    })

    it("does not fan out when sender is not a participant of the target DM", async () => {
      const { durable, env } = createDO()
      // A DM is a type=dm channel now; a non-member sender can't see it, so
      // getChannelForMember returns null and fanOutTyping bails.
      mockGetChannelForMember.mockResolvedValueOnce(null)

      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "attacker", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "dm-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flush()

      expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "dm-1", "attacker")
      expect((env.WS_DO as any).get).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("does not fan out typing start or stop when sender lacks channel write permission (read or none)", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "ch-ro", serverId: "srv-1", type: "text" })
      mockCanUserWriteChannel.mockResolvedValue(false)

      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "bot-readonly", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "ch-ro", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.stop", channelId: "ch-ro", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flush()

      expect(mockCanUserWriteChannel).toHaveBeenCalledWith(expect.anything(), "ch-ro", "bot-readonly")
      expect((env.WS_DO as any).get).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("fans out to the other participant when sender IS a DM participant", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValueOnce({ id: "dm-1", serverId: null, type: "dm" })
      mockGetChannelType.mockResolvedValueOnce("dm")
      mockListChannelMemberUserIds.mockResolvedValueOnce(["alice", "bob"])
      mockGetDMPeer.mockResolvedValueOnce({ otherUserId: "bob" })

      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "alice", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "dm-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flush()

      expect((env.WS_DO as any).idFromName).toHaveBeenCalledWith("room:channel:dm-1")
      expect((env.WS_DO as any).idFromName).not.toHaveBeenCalledWith("user:alice")
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
    })

    it("does not fan out DM typing start or stop after unfriend", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "dm-1", serverId: null, type: "dm" })
      mockGetDMPeer.mockResolvedValue({ otherUserId: "bob" })
      mockIsBlocked.mockResolvedValue(false)
      mockAreFriends.mockResolvedValue(false)

      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "alice", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "dm-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.stop", channelId: "dm-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flushAsyncWork()

      expect(mockD1WithSession).toHaveBeenCalledWith("first-primary")
      expect(mockAreFriends).toHaveBeenCalledWith(expect.anything(), "alice", "bob")
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      expect((env.WS_DO as any).get).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("keeps block above accepted friendship for DM typing", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "dm-1", serverId: null, type: "dm" })
      mockGetDMPeer.mockResolvedValue({ otherUserId: "bob" })
      mockIsBlocked.mockResolvedValue(true)
      mockAreFriends.mockResolvedValue(true)

      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "alice", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "dm-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flushAsyncWork()

      expect(mockAreFriends).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("keeps membership retry separate and skips recipient-list D1 reads on server channels", async () => {
      const { durable } = createDO()
      mockGetChannelForMember
        .mockRejectedValueOnce(new Error("SQLITE_BUSY"))
        .mockResolvedValueOnce({ id: "chan-1", serverId: "server-1" })
      mockWithD1Retry.mockImplementation(async (fn, opts) => {
        if ((opts as { route?: string }).route !== "ws-do:client-typing-membership") return fn()
        try { return await fn() } catch { return fn() }
      })
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "chan-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flushAsyncWork()

      expect(mockGetChannelForMember).toHaveBeenCalledTimes(2)
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      const request = mockStubFetch.mock.calls[0]![0] as Request
      expect(JSON.parse(await request.text())).toEqual({
        senderUserId: "sender-1",
        event: {
          type: "community:typing.start",
          channelId: "chan-1",
          userId: "sender-1",
        },
      })
    })

    it("rejects non-string channelId on typing.start and typing.stop before touching D1 or typingDedup", async () => {
      const { durable } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      for (const badChannelId of [123, { id: "ch" }, ["ch"], ""]) {
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "community:typing.start", channelId: badChannelId, schemaVersion: BUSINESS_SCHEMA_VERSION }),
        )
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "community:typing.stop", channelId: badChannelId, schemaVersion: BUSINESS_SCHEMA_VERSION }),
        )
      }
      await flushAsyncWork()

      expect(mockGetChannelForMember).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("keeps room typing delivery concurrency bounded by the class-owned batch size of forty", async () => {
      const { durable, env } = createDO()
      for (let index = 0; index < 81; index++) {
        await durable.fetch(new Request("http://internal/room/focus", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: `recipient-${index}`, active: true }),
        }))
      }
      let active = 0
      let maximum = 0
      const fetch = vi.fn(async () => {
        active += 1
        maximum = Math.max(maximum, active)
        await Promise.resolve()
        active -= 1
        return new Response(JSON.stringify({ sent: 1 }))
      })
      ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockReturnValue({ fetch })

      await durable.fetch(new Request("http://internal/room/typing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderUserId: "sender-1",
          event: {
            type: "community:typing.start",
            channelId: "chan-1",
            userId: "sender-1",
          },
        }),
      }))

      expect(fetch).toHaveBeenCalledTimes(81)
      expect(maximum).toBe(40)
    })

    it("logs a serialized fan-out failure and accepts the next operation", async () => {
      const { durable } = createDO()
      mockGetChannelForMember
        .mockRejectedValueOnce(new Error("D1 unavailable"))
        .mockResolvedValueOnce({ id: "chan-1", serverId: "server-1" })
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.start", channelId: "chan-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.stop", channelId: "chan-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )

      expect(mockLogWarn).toHaveBeenCalledWith("community:typing.start fan-out failed", {
        err: "Error: D1 unavailable",
      })
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
      const request = mockStubFetch.mock.calls[0]![0] as Request
      expect(JSON.parse(await request.text())).toEqual({
        senderUserId: "sender-1",
        event: {
          type: "community:typing.stop",
          channelId: "chan-1",
          userId: "sender-1",
        },
      })
    })

    it("rejects typing.stop before authentication", async () => {
      const { durable } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "sender-1", authenticated: false })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.stop", channelId: "chan-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flushAsyncWork()

      expect(ws.close).toHaveBeenCalledWith(1008, "Not authenticated")
      expect(mockGetChannelForMember).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("consumes a typing.stop without a channel and does not fan out", async () => {
      const { durable } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.stop", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flushAsyncWork()

      expect(mockGetChannelForMember).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("preserves typingDedup across typing.stop while keeping stop fan-out membership-authorized", async () => {
      const { durable, env } = createDO()
      const typingDedup = (durable as unknown as {
        typingDedup: Map<string, Map<string, number>>
      }).typingDedup
      typingDedup.set("chan-1", new Map([
        ["sender-1", 10_000],
        ["other-1", 11_000],
      ]))
      typingDedup.set("chan-2", new Map([["sender-1", 12_000]]))
      mockGetChannelForMember.mockResolvedValue({ id: "chan-1", serverId: "server-1" })
      mockResolveScopeMemberUserIds.mockResolvedValue(["sender-1", "recipient-1"])
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.stop", channelId: "chan-1", userId: "spoofed-user", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flushAsyncWork()

      expect(typingDedup.get("chan-1")).toEqual(new Map([
        ["sender-1", 10_000],
        ["other-1", 11_000],
      ]))
      expect(typingDedup.get("chan-2")).toEqual(new Map([["sender-1", 12_000]]))
      expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "chan-1", "sender-1")
      expect((env.WS_DO as any).idFromName).toHaveBeenCalledWith("room:channel:chan-1")
      const request = mockStubFetch.mock.calls[0]![0] as Request
      expect(JSON.parse(await request.text())).toEqual({
        senderUserId: "sender-1",
        event: {
          type: "community:typing.stop",
          channelId: "chan-1",
          userId: "sender-1",
        },
      })
    })

    it("does not fan out a typing.stop from a non-member", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue(null)
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "attacker", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "community:typing.stop", channelId: "chan-private", schemaVersion: BUSINESS_SCHEMA_VERSION }),
      )
      await flushAsyncWork()

      expect(mockGetChannelForMember).toHaveBeenCalledWith(
        expect.anything(),
        "chan-private",
        "attacker",
      )
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("serializes a delayed start-stop sequence and throttles immediate start within window", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "chan-1", serverId: "server-1" })
      mockResolveScopeMemberUserIds.mockResolvedValue(["sender-1", "recipient-1"])
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "sender-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      let releaseFirstFetch!: () => void
      mockStubFetch.mockImplementationOnce(() => new Promise<Response>((resolve) => {
        releaseFirstFetch = () => resolve(new Response(null, { status: 200 }))
      }))
      const now = vi.spyOn(Date, "now").mockReturnValue(10_000)
      try {
        const deliveries = [
          "community:typing.start",
          "community:typing.stop",
          "community:typing.start",
        ].map((type) => (
          durable.webSocketMessage(
            ws as any,
            JSON.stringify({ type, channelId: "chan-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
          )
        ))
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(1)
        releaseFirstFetch()
        await Promise.all(deliveries)

        const frames = await Promise.all(mockStubFetch.mock.calls.map(async ([request]) => (
          JSON.parse(await (request as Request).text()) as { event: { type: string } }
        )))
        expect(frames.map((frame) => frame.event.type)).toEqual([
          "community:typing.start",
          "community:typing.stop",
        ])

        now.mockReturnValue(10_000 + TYPING_INDICATOR_THROTTLE_MS)
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "community:typing.start", channelId: "chan-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
        )
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(3)
      } finally {
        now.mockRestore()
      }
    })

    it("ignores an out-of-order earlier focus.set so it never unregisters the newer focused channel", async () => {
      const { durable, ctx, env } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "viewer-1",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: Date.now() + 60_000,
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      let releaseOldChannelLookup!: () => void
      mockListReadableChannelsForUser
        .mockImplementationOnce(
          () => new Promise((resolve) => {
            releaseOldChannelLookup = () => resolve([{ id: "ch_old", serverId: "srv_1", parentChannelId: null }])
          }),
        )
        .mockResolvedValueOnce([{ id: "ch_new", serverId: "srv_1", parentChannelId: null }])

      const firstFocus = durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "community:focus.set",
          serverId: "srv_1",
          channelIds: ["ch_old"],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )
      const secondFocus = durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "community:focus.set",
          serverId: "srv_1",
          channelIds: ["ch_new"],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )

      await secondFocus
      releaseOldChannelLookup()
      await firstFocus

      const attachment = ws.deserializeAttachment() as { focusedServerId?: string | null; focusedChannelIds?: string[] }
      expect(attachment.focusedServerId).toBe("srv_1")
      expect(attachment.focusedChannelIds).toEqual(["ch_new"])

      const idCalls = (env.WS_DO as any).idFromName.mock.calls.map((c: unknown[]) => c[0])
      expect(idCalls).toContain("room:channel:ch_new")
      expect(idCalls).not.toContain("room:channel:ch_old")

      const focusPayloads = await Promise.all(
        mockStubFetch.mock.calls
          .filter(([req]) => (req as Request).url === "http://internal/room/focus")
          .map(async ([req]) => JSON.parse(await (req as Request).clone().text()) as { userId: string; active: boolean }),
      )
      expect(focusPayloads.every((payload) => payload.active === true)).toBe(true)
    })

    it("does not register rooms for a focus.set that completes after the socket closes", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "viewer-1",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: Date.now() + 60_000,
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      let releaseLookup!: () => void
      mockListReadableChannelsForUser.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseLookup = () => resolve([{ id: "ch_late", serverId: "srv_1", parentChannelId: null }])
        }),
      )

      const pendingFocus = durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "community:focus.set",
          serverId: "srv_1",
          channelIds: ["ch_late"],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )
      await flushAsyncWork()
      await durable.webSocketClose(ws as any, 1000, "closed", true)
      releaseLookup()
      await pendingFocus

      const focusCalls = mockStubFetch.mock.calls.filter(([req]) => (req as Request).url === "http://internal/room/focus")
      expect(focusCalls).toHaveLength(0)
    })

    it("caches positive server-channel typing auth within 20s TTL (0 D1 calls on warm hits) and invalidates immediately on role demotion & ownership transfer", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "ch-warm", serverId: "srv-1", type: "text" })
      mockCanUserWriteChannel.mockResolvedValue(true)
      let clock = 20_000
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock)
      const ws = createMockWebSocket()
      ws.serializeAttachment({
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "sender-warm",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: clock + 600_000,
      })
      try {
        for (let i = 0; i < 4; i += 1) {
          await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.start", channelId: "ch-warm", schemaVersion: BUSINESS_SCHEMA_VERSION }))
          await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.stop", channelId: "ch-warm", schemaVersion: BUSINESS_SCHEMA_VERSION }))
          clock += 4_000
        }
        await flushAsyncWork()
        expect(mockGetChannelForMember).toHaveBeenCalledTimes(1)
        expect(mockCanUserWriteChannel).toHaveBeenCalledTimes(1)

        // Role demotion control event delivered to User DO must invalidate typing cache immediately
        await durable.fetch(new Request("http://internal/community-broadcast", {
          method: "POST",
          headers: {
            "X-Alook-Community-Contract": String(BUSINESS_SCHEMA_VERSION),
            [INTERNAL_USER_TARGET_HEADER]: "sender-warm",
          },
          body: JSON.stringify({
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:member.update",
            serverId: "srv-1",
            memberId: "sm-warm",
            userId: "sender-warm",
            changes: { role: "member" },
          }),
        }))
        mockCanUserWriteChannel.mockResolvedValueOnce(false)
        mockStubFetch.mockClear()
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.start", channelId: "ch-warm", schemaVersion: BUSINESS_SCHEMA_VERSION }))
        await flushAsyncWork()
        expect(mockCanUserWriteChannel).toHaveBeenCalledTimes(2)
        expect(mockStubFetch).not.toHaveBeenCalled()

        // Re-warm cache, then server ownership transfer must also invalidate immediately
        mockCanUserWriteChannel.mockResolvedValue(true)
        clock += 4_000
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.start", channelId: "ch-warm", schemaVersion: BUSINESS_SCHEMA_VERSION }))
        await flushAsyncWork()
        expect(mockCanUserWriteChannel).toHaveBeenCalledTimes(3)

        await durable.fetch(new Request("http://internal/community-broadcast", {
          method: "POST",
          headers: {
            "X-Alook-Community-Contract": String(BUSINESS_SCHEMA_VERSION),
            [INTERNAL_USER_TARGET_HEADER]: "sender-warm",
          },
          body: JSON.stringify({
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:server.update",
            serverId: "srv-1",
            changes: { ownerId: "new-owner" },
          }),
        }))
        mockCanUserWriteChannel.mockResolvedValueOnce(false)
        mockStubFetch.mockClear()
        clock += 4_000
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.start", channelId: "ch-warm", schemaVersion: BUSINESS_SCHEMA_VERSION }))
        await flushAsyncWork()
        expect(mockCanUserWriteChannel).toHaveBeenCalledTimes(4)
        expect(mockStubFetch).not.toHaveBeenCalled()
      } finally {
        nowSpy.mockRestore()
      }
    })

    it("keeps 1:1 DM typing uncached so self-unfriend blocks typing immediately even without a control event to the actor DO (P0-2)", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "dm-self-unfriend", serverId: null, type: "dm" })
      mockGetChannelType.mockResolvedValue("dm")
      mockListChannelMemberUserIds.mockResolvedValue(["alice", "bob"])
      mockCanUserWriteChannel.mockResolvedValue(true)
      mockGetDMPeer.mockResolvedValue({ otherUserId: "bob" })
      mockIsBlocked.mockResolvedValue(false)
      mockAreFriends.mockResolvedValue(true)

      let clock = 50_000
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock)
      const ws = createMockWebSocket()
      ws.serializeAttachment({
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "alice",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: clock + 600_000,
      })
      try {
        // Alice types while friends -> succeeds
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.start", channelId: "dm-self-unfriend", schemaVersion: BUSINESS_SCHEMA_VERSION }))
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(1)

        // Alice unfriends Bob: no community:friend.remove is broadcast to Alice's DO
        mockAreFriends.mockResolvedValue(false)
        mockStubFetch.mockClear()
        clock += 4_000
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.start", channelId: "dm-self-unfriend", schemaVersion: BUSINESS_SCHEMA_VERSION }))
        await flushAsyncWork()
        expect(mockStubFetch).not.toHaveBeenCalled()
      } finally {
        nowSpy.mockRestore()
      }
    })

    it("uses primary D1 for focus.set server membership and serializes eviction against in-flight focus.set", async () => {
      const { context } = createPresenceDomain()
      const ws = createMockWebSocket()
      const state = {
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user" as const,
        userId: "u-kicked",
        authenticated: true,
        sessionId: "sess-1",
        sessionValidUntil: Date.now() + 60_000,
      }
      ws.serializeAttachment(state)
      ;(context.ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      let resolveMember!: (val: { id: string } | null) => void
      mockGetMember.mockImplementationOnce(
        () => new Promise((resolve) => { resolveMember = resolve }),
      )

      // Start focus.set for srv-kicked; pause while D1 getMember is in flight
      const focusPromise = handleClientFocusSet(context, ws as any, state, {
        type: "community:focus.set",
        serverId: "srv-kicked",
        channelIds: [],
      })
      expect(mockD1WithSession).toHaveBeenCalledWith("first-primary")

      // Kick arrives before focus.set finishes D1 check
      await evictRevokedFocusForControlEvents(context, "u-kicked", [{
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:member.leave",
        serverId: "srv-kicked",
        userId: "u-kicked",
      } as any])

      // Stale member lookup now resolves as truthy; focus.set MUST abort
      resolveMember({ id: "stale-mem" })
      await focusPromise

      const finalAttachment = ws.deserializeAttachment() as { focusedServerId?: string | null }
      expect(finalAttachment.focusedServerId ?? null).toBeNull()
      // Only removeOnline eviction fetch should occur, never a focused:true join
      for (const [req] of mockStubFetch.mock.calls as [Request][]) {
        const body = await req.clone().json() as { focused?: boolean }
        expect(body.focused).not.toBe(true)
      }
    })

    it("preserves typingDedup throttle across typing.stop and caps typingDedup map size at 200", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "ch-throttle", serverId: "srv-1", type: "text" })
      mockGetChannelType.mockResolvedValue("text")
      mockCanUserWriteChannel.mockResolvedValue(true)

      let clock = 80_000
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock)
      const ws = createMockWebSocket()
      ws.serializeAttachment({
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "u-spam",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: clock + 600_000,
      })
      try {
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.start", channelId: "ch-throttle", schemaVersion: BUSINESS_SCHEMA_VERSION }))
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(1)

        // Rapid stop + immediate start within throttle window must NOT fan out a second typing.start
        clock += 200
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.stop", channelId: "ch-throttle", schemaVersion: BUSINESS_SCHEMA_VERSION }))
        await flushAsyncWork()
        const afterStopCalls = mockStubFetch.mock.calls.length

        clock += 200
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "community:typing.start", channelId: "ch-throttle", schemaVersion: BUSINESS_SCHEMA_VERSION }))
        await flushAsyncWork()
        expect(mockStubFetch).toHaveBeenCalledTimes(afterStopCalls)

        // Distinct channels within same window must stay capped at <= 200 scopes
        for (let i = 0; i < 230; i += 1) {
          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "community:typing.start",
            channelId: `ch-cap-${i}`,
            schemaVersion: BUSINESS_SCHEMA_VERSION,
          }))
        }
        await flushAsyncWork()
        expect((durable as unknown as { typingDedup: Map<string, unknown> }).typingDedup.size).toBeLessThanOrEqual(200)
      } finally {
        nowSpy.mockRestore()
      }
    })

  })
})
