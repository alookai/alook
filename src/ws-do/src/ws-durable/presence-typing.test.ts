import { BUSINESS_SCHEMA_VERSION, createLogger, TYPING_INDICATOR_THROTTLE_MS } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockWebSocket, type MockWebSocket } from "../__mocks__/cf"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import {
  CFResponse,
  cleanupHarness,
  createAuthUserSocket,
  createDO,
  createUserSocket,
  flushAsyncWork,
  mockAreFriends,
  mockCanUserWriteChannel,
  mockD1WithSession,
  mockGetBotPresenceStates,
  mockGetChannelForMember,
  mockGetChannelType,
  mockGetCoMemberUserIds,
  mockGetDMPeer,
  mockGetFriendUserIds,
  mockGetMember,
  mockGetUserInternal,
  mockGetValidSessionWithIdentity,
  mockIsBlocked,
  mockIsBotOnline,
  mockIsThreadParticipant,
  mockListActiveBotIdsForOwner,
  mockListBotsForMachine,
  mockListChannelMemberUserIds,
  mockListGroupDmPeerUserIds,
  mockListMembers,
  mockListReadableChannelsForUser,
  mockListServerIdsForUser,
  mockListThreadParticipantUserIds,
  mockListVisibleServerIdsForBot,
  mockLogWarn,
  mockResolveChannelRecipientUserIds,
  mockResolveScopeMemberUserIds,
  mockStubFetch,
  mockWithD1Retry,
  postCommunityBroadcast,
  readSentFrames,
  readStubFetchBodies,
  readStubFetchCalls,
  resetHarness,
  sendWsJson,
} from "./test-harness"
import { ChannelAccessCache } from "./channel-access-cache"
import {
  addPendingClearedStatusBotId,
  clearMachinePendingSync,
  createMachineRuntimeSyncState,
  hydrateMachinePendingSync,
  MAX_PENDING_CLEARED_STATUS_BOT_IDS,
  persistMachinePendingSync,
  type WsDurableContext,
} from "./internal"
import { flushPendingClearedStatuses, publishMachinePresence } from "./machine-presence"
import { broadcastBotStatusUpdates } from "./ws-actor-egress"
import {
  broadcastPresence,
  broadcastToAudience,
  evictRevokedFocusForControlEvents,
  handleClientFocusSet,
  sendPresenceSnapshot,
} from "./presence-typing"
import { createScopeRoomState } from "./scope-room"

type Durable = ReturnType<typeof createDO>["durable"]

function createPresenceDomain() {
  const { ctx, env } = createDO()
  return {
    env,
    context: {
      ctx,
      env,
      log: createLogger({ service: "presence-test" }),
      typingDedup: new Map<string, Map<string, number>>(),
      typingFanoutChains: new Map<string, Promise<void>>(),
      typingDedupMs: TYPING_INDICATOR_THROTTLE_MS,
      subrequestBatchSize: 40,
      channelAccessCache: new ChannelAccessCache(),
      scopeRoom: createScopeRoomState(),
    },
  }
}

function postRawBroadcast(durable: Durable, body: string | Record<string, unknown>, targetUserId?: string) {
  return durable.fetch(new Request("http://internal/broadcast", {
    method: "POST",
    ...(targetUserId ? { headers: { [INTERNAL_USER_TARGET_HEADER]: targetUserId } } : {}),
    body: typeof body === "string" ? body : JSON.stringify(body),
  }))
}

function checkUserOnline(durable: Durable, userId?: string) {
  const url = userId ? `http://internal/check-user-online?userId=${userId}` : "http://internal/check-user-online"
  return durable.fetch(new Request(url)).then((res) => res.json())
}

function sendTyping(
  durable: Durable,
  ws: MockWebSocket,
  channelId?: unknown,
  kind: "start" | "stop" = "start",
  extra: Record<string, unknown> = {},
  options?: { allowInvalid?: boolean },
) {
  return sendWsJson(durable, ws, {
    type: `community:typing.${kind}`,
    ...(channelId !== undefined ? { channelId } : {}),
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    ...extra,
  }, options)
}

function sendFocusSet(durable: Durable, ws: MockWebSocket, serverId: string, channelIds: string[]) {
  return sendWsJson(durable, ws, {
    type: "community:focus.set",
    serverId,
    channelIds,
    schemaVersion: BUSINESS_SCHEMA_VERSION,
  })
}

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  describe("fetch — broadcast", () => {
    it("sends message to all authenticated connections", async () => {
      const { durable, getWebSockets } = createDO()
      // Set up two WebSockets: one authenticated, one not
      const wsAuth = createAuthUserSocket("u1")
      const wsUnauth = createUserSocket({ userId: "", authenticated: false })
      getWebSockets.mockReturnValue([wsAuth, wsUnauth])

      const payload = { type: "runtime.status", daemonId: "d1", workspaceId: "w1", status: "online" }
      const res = await postRawBroadcast(durable, payload, "u1")

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 1 })
      expect(wsAuth.send).toHaveBeenCalledWith(JSON.stringify(payload))
      expect(wsUnauth.send).not.toHaveBeenCalled()
    })

    it("returns sent: 0 when no connections exist", async () => {
      const { durable, getWebSockets } = createDO()
      getWebSockets.mockReturnValue([])

      const res = await postRawBroadcast(durable, '{"type":"test"}', "u1")

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 0 })
    })

    it("skips connections that throw on send (already closed)", async () => {
      const { durable, getWebSockets } = createDO()
      const wsOpen = createAuthUserSocket("u1", {}, WebSocket.OPEN)
      const wsClosed = createAuthUserSocket("u1", {}, WebSocket.CLOSED)
      wsClosed.send.mockImplementation(() => { throw new Error("Connection closed") })
      getWebSockets.mockReturnValue([wsOpen, wsClosed])

      const res = await postRawBroadcast(durable, '{"type":"test"}', "u1")

      expect(wsOpen.send).toHaveBeenCalled()
      expect(wsClosed.send).toHaveBeenCalled()
      expect(await res.json()).toEqual({ sent: 1 })
    })

    it("sweeps an authenticated historical mismatch before sending", async () => {
      const { durable, getWebSockets } = createDO()
      const attacker = createAuthUserSocket("attacker")
      getWebSockets.mockReturnValue([attacker])

      const res = await postRawBroadcast(durable, '{"type":"private.event"}', "victim")

      expect(await res.json()).toEqual({ sent: 0 })
      expect(attacker.send).not.toHaveBeenCalled()
      expect(attacker.deserializeAttachment()).toMatchObject({ type: "user", userId: "attacker", authenticated: false })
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
      const { durable, getWebSockets } = createDO()
      const victim = createAuthUserSocket("victim")
      const attacker = createAuthUserSocket("attacker")
      getWebSockets.mockReturnValue([attacker, victim])

      const res = await postRawBroadcast(durable, '{"type":"private.event"}', "victim")

      expect(await res.json()).toEqual({ sent: 1 })
      expect(victim.send).toHaveBeenCalledWith('{"type":"private.event"}')
      expect(victim.close).not.toHaveBeenCalled()
      expect(attacker.send).not.toHaveBeenCalled()
      expect(attacker.close).toHaveBeenCalledWith(1008, "Unauthorized")
    })

    it("keeps markerless daemon broadcasts working", async () => {
      const { durable, getWebSockets } = createDO()
      const daemon = createMockWebSocket()
      daemon.serializeAttachment({ type: "daemon", daemonId: "daemon-1", userId: "owner-1", authenticated: true })
      getWebSockets.mockReturnValue([daemon])

      const res = await postRawBroadcast(durable, '{"type":"command"}')

      expect(await res.json()).toEqual({ sent: 1 })
      expect(daemon.send).toHaveBeenCalledWith('{"type":"command"}')
      expect(daemon.close).not.toHaveBeenCalled()
    })
  })

  describe("fetch — /check-user-online (memory-only, keyed by ?userId=)", () => {
    it("answers strictly from in-memory authenticated sockets without touching D1", async () => {
      const { durable, getWebSockets } = createDO()
      getWebSockets.mockReturnValue([])

      expect(await checkUserOnline(durable, "bot-1")).toEqual({ online: false })
      expect(mockGetUserInternal).not.toHaveBeenCalled()
      expect(mockIsBotOnline).not.toHaveBeenCalled()
    })

    it("answers false when no authenticated socket exists", async () => {
      const { durable } = createDO()

      expect(await checkUserOnline(durable, "bot-1")).toEqual({ online: false })
    })

    it("returns online: true for a matching authenticated socket with zero D1 reads", async () => {
      const { durable, getWebSockets } = createDO()
      getWebSockets.mockReturnValue([createAuthUserSocket("human-1")])

      expect(await checkUserOnline(durable, "human-1")).toEqual({ online: true })
      expect(mockGetUserInternal).not.toHaveBeenCalled()
      expect(mockIsBotOnline).not.toHaveBeenCalled()
    })

    it("fails closed and sweeps user sockets when userId is missing entirely", async () => {
      const { durable, getWebSockets } = createDO()
      const wsAuth = createAuthUserSocket("u1")
      getWebSockets.mockReturnValue([wsAuth])

      expect(await checkUserOnline(durable)).toEqual({ online: false })
      expect(wsAuth.deserializeAttachment()).toMatchObject({ type: "user", userId: "u1", authenticated: false })
      expect(wsAuth.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(mockGetUserInternal).not.toHaveBeenCalled()
    })

    it("sweeps a historical mismatch and never reports the victim online", async () => {
      const { durable, getWebSockets } = createDO()
      const attacker = createAuthUserSocket("attacker")
      getWebSockets.mockReturnValue([attacker])

      expect(await checkUserOnline(durable, "victim")).toEqual({ online: false })
      expect(attacker.deserializeAttachment()).toMatchObject({ type: "user", userId: "attacker", authenticated: false })
      expect(attacker.close).toHaveBeenCalledWith(1008, "Unauthorized")

      await durable.webSocketClose(attacker as any, 1008, "Unauthorized", true)
      await flushAsyncWork()

      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })
  })

  describe("presence audience — scoped server rooms + friends", () => {
    const mockPeersOnline = () => mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ online: true })))

    it("sendPresenceSnapshot queries direct friends without querying global co-members", async () => {
      const { context } = createPresenceDomain()
      mockGetCoMemberUserIds.mockResolvedValue(["member-a", "shared-b"])
      mockGetFriendUserIds.mockResolvedValue(["shared-b", "friend-c"])
      mockPeersOnline()
      const ws = createMockWebSocket()

      await sendPresenceSnapshot(context, ws as any, "user-1")

      const [snapshotFrame] = readSentFrames<{ type: string; onlineUserIds: string[] }>(ws)
      expect(new Set(snapshotFrame!.onlineUserIds)).toEqual(new Set(["shared-b", "friend-c"]))
      expect(snapshotFrame!.onlineUserIds).toHaveLength(2)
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
      expect((mockStubFetch.mock.calls[0]![0] as Request).url).toBe("http://internal/community-broadcast")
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
      mockPeersOnline()
      const ws = createMockWebSocket()

      await sendPresenceSnapshot(context, ws as any, "user-1")

      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
        type: "community:presence.snapshot",
        onlineUserIds: ["friend-c"],
        scope: "direct",
        scopeUserIds: [],
        botStatuses: [],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }))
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
      mockPeersOnline()
      const ws = createMockWebSocket()

      await sendPresenceSnapshot(context, ws as any, "user-1")

      const [scopedFrame] = readSentFrames(ws)
      expect(scopedFrame).toMatchObject({
        type: "community:presence.snapshot",
        scope: "direct",
        scopeUserIds: ["bot-owned-1", "bot-owned-2"],
        botStatuses: [{ userId: "bot-owned-1", statusEmoji: "⚡", statusText: "Working on it" }],
      })
      expect(new Set(scopedFrame!.onlineUserIds as string[])).toEqual(
        new Set(["bot-owned-1", "human-friend-1", "human-friend-2"]),
      )

      // Transient D1 failure -> fail open with unscoped onlineUserIds only (no scope / scopeUserIds / botStatuses).
      ws.send.mockClear()
      mockListActiveBotIdsForOwner.mockResolvedValueOnce(["bot-owned-1"])
      mockGetBotPresenceStates.mockRejectedValueOnce(new Error("D1_ERROR: transient"))
      await sendPresenceSnapshot(context, ws as any, "user-1")

      const [degradedFrame] = readSentFrames(ws)
      expect(degradedFrame!.type).toBe("community:presence.snapshot")
      expect(degradedFrame).not.toHaveProperty("scope")
      expect(degradedFrame).not.toHaveProperty("scopeUserIds")
      expect(degradedFrame).not.toHaveProperty("botStatuses")
      expect(new Set(degradedFrame!.onlineUserIds as string[])).toEqual(
        new Set(["human-friend-1", "human-friend-2", "bot-owned-1"]),
      )
    })

    it("includes group_dm peers in direct presence snapshots and live broadcasts (deduped, self excluded)", async () => {
      const { context, env } = createPresenceDomain()
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockListGroupDmPeerUserIds.mockResolvedValue(["group-peer-1", "friend-1", "user-1"])
      mockListServerIdsForUser.mockResolvedValue([])
      mockPeersOnline()
      const ws = createMockWebSocket()

      await sendPresenceSnapshot(context, ws as any, "user-1")
      const [snapshotFrame] = readSentFrames<{ type: string; onlineUserIds: string[] }>(ws)
      expect(snapshotFrame!.type).toBe("community:presence.snapshot")
      expect(snapshotFrame!.onlineUserIds.sort()).toEqual(["friend-1", "group-peer-1"])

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
          return new CFResponse(JSON.stringify({ sent: 1 }))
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

      expect(delivered).toEqual([
        {
          target: "user:non-friend-group-peer",
          body: expect.objectContaining({
            type: "community:status.update",
            userId: "bot-1",
            statusEmoji: "⚡",
            statusText: "Working on it",
          }),
        },
        {
          target: "user:non-friend-group-peer",
          body: expect.objectContaining({
            type: "community:status.update",
            userId: "bot-1",
            statusEmoji: null,
            statusText: "",
          }),
        },
      ])
    })

    it("authentication snapshot sends only fulfilled non-stale online friend entries in one frame", async () => {
      const { durable, env } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "user-1", name: "User", discriminator: "0001" })
      mockGetFriendUserIds.mockResolvedValue(["online", "offline", "stale", "rejected"])
      ;(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mockImplementation((name: string) => name)
      ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({
        fetch: vi.fn(async (request: Request) => {
          if (request.method === "POST") return new CFResponse(JSON.stringify({ sent: 1 }))
          if (id === "user:online") return new CFResponse(JSON.stringify({ online: true }))
          if (id === "user:offline") return new CFResponse(JSON.stringify({ online: false }))
          if (id === "user:stale") return new CFResponse(JSON.stringify({ online: false, stale: true }))
          throw new Error("unreachable user DO")
        }),
      }))
      const ws = createUserSocket({ userId: "", targetUserId: "user-1", authenticated: false })

      await sendWsJson(durable, ws, { type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION })
      await flushAsyncWork()

      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION }))
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
        type: "community:presence.snapshot",
        onlineUserIds: ["online"],
        scope: "direct",
        scopeUserIds: [],
        botStatuses: [],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }))
      expect(readSentFrames(ws)).toContainEqual({
        type: "community:bot.runtime_snapshot",
        bots: [],
        snapshotAt: expect.any(String),
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      expect(readSentFrames(ws)).toContainEqual({
        type: "community:bot.context_usage",
        bots: [],
        snapshot: true,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      expect(ws.send).toHaveBeenCalledTimes(4)
    })
  })

  describe("typed machine presence and generic user delivery", () => {
    type NotifyInternals = { notifyUserDO(userId: string, payload: unknown): Promise<void> }
    const machineStatus = (status: "online" | "offline") => ({
      type: "community:machine.status" as const,
      machineId: "m1",
      status,
      lastSeenAt: "2026-01-01T00:00:00.000Z",
    })
    const botOne = { id: "bot-1", name: "Bot One", discriminator: "0001", description: "" }

    it("fans out community:presence.update(online: true) to every bot bound to the machine, beyond the owner notify", async () => {
      const { context, env } = createPresenceDomain()
      mockListBotsForMachine.mockResolvedValue([
        botOne,
        { id: "bot-2", name: "Bot Two", discriminator: "0002", description: "" },
      ])
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
      mockStubFetch.mockClear()

      await publishMachinePresence(context, "owner-1", machineStatus("online"))

      expect(mockListBotsForMachine).toHaveBeenCalledWith({}, "m1")
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:owner-1")
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:viewer-1")

      const requests = await readStubFetchCalls<{
        op?: string
        events?: Array<{ userId?: string; online?: boolean }>
        userId?: string
      }>()
      // 1 owner notify (/community-broadcast) + 1 replace_machine (/owned-bot-runtime) + 1 viewer batch.
      expect(requests).toHaveLength(3)
      const ownerNotify = requests.find(
        (r) => r.targetUserId === "owner-1" && r.url === "http://internal/community-broadcast",
      )
      expect(ownerNotify?.url).toBe("http://internal/community-broadcast")
      const runtimeRecover = requests.find((r) => r.url === "http://internal/owned-bot-runtime")
      expect(runtimeRecover?.body.op).toBe("replace_machine")
      const viewerBatch = requests.find((r) => r.targetUserId === "viewer-1")
      expect(viewerBatch?.url).toBe("http://internal/community-broadcast-batch")
      expect(viewerBatch?.body.events).toEqual([
        expect.objectContaining({ type: "community:presence.update", userId: "bot-1", online: true }),
        expect.objectContaining({ type: "community:presence.update", userId: "bot-2", online: true }),
      ])
      expect(requests.every((r) => !("contractVersion" in r.body))).toBe(true)
    })

    it("coalesces per-peer multi-bot presence without cross-bot leakage and keeps single-bot on /community-broadcast", async () => {
      const { context } = createPresenceDomain()
      mockListBotsForMachine.mockResolvedValue([
        botOne,
        { id: "bot-2", name: "Bot Two", discriminator: "0002", description: "" },
        { id: "bot-3", name: "Bot Three", discriminator: "0003", description: "" },
      ])
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockImplementation(async (_db, uid) => {
        if (uid === "bot-1") return ["owner-1", "friend-shared", "friend-only-1"]
        if (uid === "bot-2") return ["owner-1", "friend-shared"]
        if (uid === "bot-3") return ["owner-1"]
        return []
      })
      mockStubFetch.mockClear()

      await publishMachinePresence(context, "owner-1", machineStatus("offline"))

      const calls = await readStubFetchCalls<{ type?: string; userId?: string; online?: boolean; events?: Array<{ userId: string; online: boolean }> }>()
      const peerCalls = calls.filter(
        (c) => c.url.includes("/community-broadcast") && c.body.type !== "community:machine.status",
      )
      expect(peerCalls).toHaveLength(3)

      const ownerBatch = peerCalls.find((c) => c.targetUserId === "owner-1")
      expect(ownerBatch?.url).toBe("http://internal/community-broadcast-batch")
      expect(ownerBatch?.body.events?.map((e) => e.userId)).toEqual(["bot-1", "bot-2", "bot-3"])

      const sharedBatch = peerCalls.find((c) => c.targetUserId === "friend-shared")
      expect(sharedBatch?.url).toBe("http://internal/community-broadcast-batch")
      expect(sharedBatch?.body.events?.map((e) => e.userId)).toEqual(["bot-1", "bot-2"])

      const only1 = peerCalls.find((c) => c.targetUserId === "friend-only-1")
      expect(only1?.url).toBe("http://internal/community-broadcast")
      expect(only1?.body).toMatchObject({ type: "community:presence.update", userId: "bot-1", online: false })
    })

    it("broadcasts online: false for every bound bot on a machine-offline transition", async () => {
      const { context } = createPresenceDomain()
      mockListBotsForMachine.mockResolvedValue([botOne])
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
      mockStubFetch.mockClear()

      await publishMachinePresence(context, "owner-1", machineStatus("offline"))

      const requests = await readStubFetchCalls()
      expect(requests.some((r) => r.rawBody.includes('"userId":"bot-1"') && r.rawBody.includes('"online":false'))).toBe(true)
    })

    it("prunes orphaned owned-bot-runtime on 0-bot online status without bot presence fanout", async () => {
      const { context } = createPresenceDomain()
      mockListBotsForMachine.mockResolvedValue([])
      mockStubFetch.mockClear()

      await publishMachinePresence(context, "owner-1", machineStatus("online"))

      const calls = await readStubFetchCalls()
      expect(calls).toHaveLength(2)
      expect(calls.some((r) => r.url === "http://internal/community-broadcast")).toBe(true)
      const runtimeRecover = calls.find((r) => r.url === "http://internal/owned-bot-runtime")
      expect(runtimeRecover?.body).toEqual({ op: "replace_machine", machineId: "m1", bots: [] })

      // If shouldContinue flips false while replace_machine is in flight, skip bot presence fanout.
      mockListBotsForMachine.mockResolvedValue([botOne])
      mockListServerIdsForUser.mockResolvedValue(["srv-1"])
      mockStubFetch.mockClear()
      let allow = true
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (req.url === "http://internal/owned-bot-runtime") allow = false
        return new Response("ok")
      })
      await publishMachinePresence(context, "owner-1", machineStatus("online"), false, undefined, () => allow)
      const abortedCalls = await readStubFetchCalls()
      expect(abortedCalls.some((r) => r.url === "http://internal/room/presence-change")).toBe(false)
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
        (durable as unknown as NotifyInternals).notifyUserDO("owner-1", "not-an-object"),
      ).resolves.toBeUndefined()
      expect(mockListBotsForMachine).not.toHaveBeenCalled()
    })

    it("keeps runtime.status on the generic internal door without changing bytes", async () => {
      const { durable } = createDO()
      mockStubFetch.mockClear()
      const payload = { type: "runtime.status", daemonId: "daemon-1", workspaceId: "workspace-1", status: "online" }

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
      mockListBotsForMachine.mockResolvedValue([botOne])
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])

      await expect(publishMachinePresence(context, "owner-1", machineStatus("online"))).resolves.toBe(false)

      // Owner notify was attempted (and failed) — bot fan-out still ran.
      expect(mockListBotsForMachine).toHaveBeenCalledWith({}, "m1")
      // Owner notify + at least one broadcastPresence fetch to viewer-1.
      expect(mockStubFetch.mock.calls.length).toBeGreaterThanOrEqual(2)
    })

    it("batches multi-bot server presence updates (online & offline) with 503 retry, 400 rolling-deploy fallback, and error logging", async () => {
      const { context } = createPresenceDomain()
      mockListBotsForMachine.mockResolvedValue([
        botOne,
        { id: "bot-2", name: "Bot Two", discriminator: "0002", description: "" },
        { id: "bot-3", name: "Bot Three", discriminator: "0003", description: "" },
      ])
      mockListServerIdsForUser.mockResolvedValue(["srv-1", "srv-2"])
      mockGetFriendUserIds.mockResolvedValue([])
      mockStubFetch.mockClear()

      // Online batch: 1 RPC per shared server
      await publishMachinePresence(context, "owner-1", machineStatus("online"))
      let roomCalls = (await readStubFetchCalls<{ userId?: string; userIds?: string[]; online?: boolean }>())
        .filter((call) => call.url === "http://internal/room/presence-change")
      expect(roomCalls).toHaveLength(2)
      for (const call of roomCalls) {
        expect(call.body).toEqual({ userIds: ["bot-1", "bot-2", "bot-3"], online: true })
      }

      // Offline batch with 503 retry on srv-1 and HTTP 400 rolling-deploy fallback -> per-bot { userId } on srv-2
      mockStubFetch.mockClear()
      let srv1Attempts = 0
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (req.url === "http://internal/room/presence-change") {
          const body = await req.clone().json() as { userId?: string; userIds?: string[] }
          if (body.userIds) {
            srv1Attempts += 1
            if (srv1Attempts === 1) return new CFResponse("busy", { status: 503 })
            if (srv1Attempts === 2) return new CFResponse(JSON.stringify({ ok: true }), { status: 200 })
            return new CFResponse("legacy room rejects userIds", { status: 400 })
          }
        }
        return new CFResponse(JSON.stringify({ ok: true }), { status: 200 })
      })

      await publishMachinePresence(context, "owner-1", machineStatus("offline"))
      roomCalls = (await readStubFetchCalls<{ userId?: string; userIds?: string[]; online?: boolean }>())
        .filter((call) => call.url === "http://internal/room/presence-change")
      const singleFallbacks = roomCalls.filter((call) => call.body.userId !== undefined)
      expect(singleFallbacks.map((c) => c.body)).toEqual([
        { userId: "bot-1", online: false },
        { userId: "bot-2", online: false },
        { userId: "bot-3", online: false },
      ])

      // listServerIdsForUsers failure logs a warning without throwing
      const warnSpy = vi.spyOn(context.log, "warn")
      mockListServerIdsForUser.mockRejectedValueOnce(new Error("D1 server lookup failed"))
      await expect(publishMachinePresence(context, "owner-1", machineStatus("online"))).resolves.toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(
        "machine_presence_server_fanout_failed",
        expect.objectContaining({ botCount: 3, online: true }),
      )

      // Room 503 failure (both single and batch chunks) and direct-peer D1 failure return false.
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (req.url === "http://internal/room/presence-change") {
          return new CFResponse("unavailable", { status: 503 })
        }
        return new CFResponse(JSON.stringify({ ok: true }), { status: 200 })
      })
      mockListServerIdsForUser.mockResolvedValue(["srv-1"])
      mockListBotsForMachine.mockResolvedValue([botOne])
      await expect(publishMachinePresence(context, "owner-1", machineStatus("online"))).resolves.toBe(false)

      mockListBotsForMachine.mockResolvedValue([
        botOne,
        { id: "bot-2", name: "Bot Two", discriminator: "0002", description: "" },
      ])
      await expect(publishMachinePresence(context, "owner-1", machineStatus("online"))).resolves.toBe(false)

      // Batch 400 fallback with single-bot 503 also returns false.
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (req.url === "http://internal/room/presence-change") {
          const body = await req.clone().json() as { userIds?: string[] }
          if (body.userIds) return new CFResponse("bad", { status: 400 })
          return new CFResponse("unavailable", { status: 503 })
        }
        return new CFResponse(JSON.stringify({ ok: true }), { status: 200 })
      })
      await expect(publishMachinePresence(context, "owner-1", machineStatus("online"))).resolves.toBe(false)

      // Direct peer D1 failure returns false.
      mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ ok: true }), { status: 200 }))
      mockGetFriendUserIds.mockRejectedValueOnce(new Error("D1 direct peer failed"))
      await expect(publishMachinePresence(context, "owner-1", machineStatus("online"))).resolves.toBe(false)
    })

    it("returns false from broadcastBotStatusUpdates on room 503, 400-fallback, or friend lookup errors", async () => {
      const { context } = createPresenceDomain()
      const status = { statusEmoji: null, statusText: null }
      mockListVisibleServerIdsForBot.mockResolvedValue(["srv-1"])
      mockGetFriendUserIds.mockResolvedValue([])

      // Single-event room 503 -> false.
      mockStubFetch.mockResolvedValueOnce(new CFResponse("busy", { status: 503 }))
      await expect(
        broadcastBotStatusUpdates(context, [{ botUserId: "bot-1", status, ownerUserId: "owner-1" }]),
      ).resolves.toBe(false)

      // Batch room 503 (2 bots in same server) -> false.
      mockStubFetch.mockResolvedValueOnce(new CFResponse("busy", { status: 503 }))
      await expect(
        broadcastBotStatusUpdates(context, [
          { botUserId: "bot-1", status, ownerUserId: "owner-1" },
          { botUserId: "bot-2", status, ownerUserId: "owner-1" },
        ]),
      ).resolves.toBe(false)

      // Batch room 400 fallback where a per-entry retry rejects -> false.
      let roomCall = 0
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/room/server-broadcast") {
          roomCall += 1
          if (roomCall === 1) return new CFResponse("bad", { status: 400 })
          if (roomCall === 2) throw new Error("network drop")
          return new CFResponse("ok", { status: 200 })
        }
        return new CFResponse(JSON.stringify({ sent: 1 }), { status: 200 })
      })
      await expect(
        broadcastBotStatusUpdates(context, [
          { botUserId: "bot-1", status, ownerUserId: "owner-1" },
          { botUserId: "bot-2", status, ownerUserId: "owner-1" },
        ]),
      ).resolves.toBe(false)

      // Direct-friend D1 failure -> false.
      mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ sent: 1 }), { status: 200 }))
      mockGetFriendUserIds.mockRejectedValueOnce(new Error("D1 friends failed"))
      await expect(
        broadcastBotStatusUpdates(context, [{ botUserId: "bot-1", status, ownerUserId: "owner-1" }]),
      ).resolves.toBe(false)

      // P1-2: Owner / direct-peer UserDO 503 (e.g. hide_my_bots = 1 with 0 visible servers) -> false!
      mockListVisibleServerIdsForBot.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue([])
      mockStubFetch.mockResolvedValueOnce(new CFResponse("unavailable", { status: 503 }))
      await expect(
        broadcastBotStatusUpdates(context, [{ botUserId: "bot-hidden", status, ownerUserId: "owner-1" }]),
      ).resolves.toBe(false)

      // P1-2: Direct-peer UserDO 503 in publishMachinePresence -> false!
      mockListBotsForMachine.mockResolvedValue([botOne])
      mockListServerIdsForUser.mockResolvedValue([])
      mockGetFriendUserIds.mockResolvedValue(["peer-1"])
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (
          req.url === "http://internal/community-broadcast"
          && req.headers.get(INTERNAL_USER_TARGET_HEADER) === "peer-1"
        ) {
          return new CFResponse("unavailable", { status: 503 })
        }
        return new CFResponse(JSON.stringify({ sent: 1 }), { status: 200 })
      })
      await expect(publishMachinePresence(context, "owner-1", machineStatus("online"))).resolves.toBe(false)

      // P1-2: Relay-broadcast path (>399 direct peers) returning 503 also returns false!
      const manyPeers = Array.from({ length: 405 }, (_, idx) => `peer-${idx}`)
      mockGetFriendUserIds.mockResolvedValueOnce(manyPeers)
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/room/relay-broadcast") {
          return new CFResponse("unavailable", { status: 503 })
        }
        return new CFResponse(JSON.stringify({ sent: 1 }), { status: 200 })
      })
      await expect(
        broadcastBotStatusUpdates(context, [{ botUserId: "bot-relay", status }]),
      ).resolves.toBe(false)

      // No direct peers (owner omitted + 0 friends) resolves cleanly when server broadcast succeeds.
      mockListVisibleServerIdsForBot.mockResolvedValue(["srv-1"])
      mockGetFriendUserIds.mockResolvedValue([])
      mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ sent: 1 }), { status: 200 }))
      await expect(
        broadcastBotStatusUpdates(context, [{ botUserId: "bot-no-peers", status }]),
      ).resolves.toBe(true)

      // flushPendingClearedStatuses supports fallbackBotIds when machineRuntimeSync is absent.
      await expect(
        flushPendingClearedStatuses(context, "owner-1", {
          shouldContinue: () => true,
          fallbackBotIds: ["bot-fallback"],
        }),
      ).resolves.toBe(true)
    })

    it("single-flights cold pending-sync hydration, prevents clear races, and retries failed deletes", async () => {
      const { context } = createPresenceDomain()
      const sync = createMachineRuntimeSyncState()
      let releaseGet!: (val: unknown) => void
      const getMock = vi.fn().mockImplementationOnce(
        () => new Promise((resolve) => { releaseGet = resolve }),
      )
      const putMock = vi.fn().mockResolvedValue(undefined)
      const deleteMock = vi.fn().mockResolvedValue(undefined)
      const syncContext: WsDurableContext = {
        ...context,
        machineRuntimeSync: sync,
        ctx: {
          ...context.ctx,
          storage: {
            get: getMock,
            put: putMock,
            delete: deleteMock,
          },
        } as unknown as DurableObjectState,
      }

      // Two concurrent cold-wake callers single-flight into one storage.get().
      const h1 = hydrateMachinePendingSync(syncContext)
      const h2 = hydrateMachinePendingSync(syncContext)
      expect(getMock).toHaveBeenCalledTimes(1)

      // Clear races with the in-flight storage.get() -> stale storage MUST NOT resurrect flags.
      await clearMachinePendingSync(syncContext)
      releaseGet({ onlinePresence: true, ownedBotRuntime: true, clearedStatusBotIds: ["bot-1"] })
      await Promise.all([h1, h2])

      expect(sync.pendingOnlinePresenceBroadcast).toBe(false)
      expect(sync.pendingOwnedBotRuntimeSync).toBe(false)
      expect(sync.pendingClearedStatusBotIds.size).toBe(0)

      // Failed storage.delete() keeps pendingSyncPersisted=true so a subsequent persist retries delete.
      sync.pendingOnlinePresenceBroadcast = true
      await persistMachinePendingSync(syncContext)
      expect(sync.pendingSyncPersisted).toBe(true)

      sync.pendingOnlinePresenceBroadcast = false
      deleteMock.mockRejectedValueOnce(new Error("storage transient"))
      await expect(persistMachinePendingSync(syncContext)).rejects.toThrow("storage transient")
      expect(sync.pendingSyncPersisted).toBe(true)

      deleteMock.mockResolvedValueOnce(undefined)
      await persistMachinePendingSync(syncContext)
      expect(sync.pendingSyncPersisted).toBe(false)

      // Concurrent persist racing clearMachinePendingSync: storage.delete MUST run after in-flight put.
      let releasePut!: () => void
      const ops: string[] = []
      putMock.mockImplementationOnce(
        () => new Promise<void>((resolve) => {
          ops.push("put:start")
          releasePut = () => {
            ops.push("put:end")
            resolve()
          }
        }),
      )
      deleteMock.mockImplementationOnce(async () => { ops.push("delete") })
      sync.pendingOnlinePresenceBroadcast = true
      const persistPromise = persistMachinePendingSync(syncContext)
      await vi.waitFor(() => expect(releasePut).toBeTypeOf("function"))
      const clearPromise = clearMachinePendingSync(syncContext)
      releasePut()
      await Promise.all([persistPromise, clearPromise])
      expect(ops).toEqual(["put:start", "put:end", "delete"])
      expect(sync.pendingSyncPersisted).toBe(false)

      // Cold unhydrated clear whose storage.delete rejects transiently MUST keep pendingSyncPersisted=true
      // so a subsequent clearMachinePendingSync retry still deletes the disk key.
      const coldSync = createMachineRuntimeSyncState()
      const coldDelete = vi.fn()
        .mockRejectedValueOnce(new Error("storage transient"))
        .mockResolvedValueOnce(undefined)
      const coldContext: WsDurableContext = {
        ...context,
        machineRuntimeSync: coldSync,
        ctx: {
          ...context.ctx,
          storage: { get: vi.fn(), put: vi.fn(), delete: coldDelete },
        } as unknown as DurableObjectState,
      }
      await expect(clearMachinePendingSync(coldContext)).rejects.toThrow("storage transient")
      expect(coldSync.pendingSyncPersisted).toBe(true)
      await clearMachinePendingSync(coldContext)
      expect(coldDelete).toHaveBeenCalledTimes(2)
      expect(coldSync.pendingSyncPersisted).toBe(false)

      // P1-3: Unhydrated persistMachinePendingSync hydrates-and-merges disk clearedStatusBotIds (never wiping),
      // and aborts without overwriting disk if storage.get fails.
      const unhydratedSync = createMachineRuntimeSyncState()
      const unhydratedPut = vi.fn().mockResolvedValue(undefined)
      const unhydratedGet = vi.fn()
        .mockRejectedValueOnce(new Error("disk read down"))
        .mockResolvedValueOnce({ clearedStatusBotIds: ["bot-disk-1"] })
      const unhydratedCtx: WsDurableContext = {
        ...context,
        machineRuntimeSync: unhydratedSync,
        ctx: {
          ...context.ctx,
          storage: { get: unhydratedGet, put: unhydratedPut, delete: vi.fn() },
        } as unknown as DurableObjectState,
      }
      unhydratedSync.pendingOnlinePresenceBroadcast = true
      await expect(persistMachinePendingSync(unhydratedCtx)).rejects.toThrow("disk read down")
      expect(unhydratedPut).not.toHaveBeenCalled()

      await persistMachinePendingSync(unhydratedCtx)
      expect(unhydratedPut).toHaveBeenCalledWith("machine_pending_sync", {
        onlinePresence: true,
        clearedStatusBotIds: ["bot-disk-1"],
      })

      // P2-2: pendingClearedStatusBotIds is capped at MAX_PENDING_CLEARED_STATUS_BOT_IDS (64).
      const cappedSync = createMachineRuntimeSyncState()
      for (let i = 0; i < MAX_PENDING_CLEARED_STATUS_BOT_IDS + 5; i += 1) {
        addPendingClearedStatusBotId(cappedSync, `bot-${i}`)
      }
      expect(cappedSync.pendingClearedStatusBotIds.size).toBe(MAX_PENDING_CLEARED_STATUS_BOT_IDS)
      expect(cappedSync.pendingClearedStatusBotIds.has("bot-0")).toBe(false)
      expect(cappedSync.pendingClearedStatusBotIds.has(`bot-${MAX_PENDING_CLEARED_STATUS_BOT_IDS + 4}`)).toBe(true)
    })
  })

  describe("webSocketMessage — community typing authz and dedup", () => {
    it("does nothing when a typing frame has no channelId", async () => {
      const { durable } = createDO()
      const ws = createAuthUserSocket("sender-1")

      await sendTyping(durable, ws, undefined, "start", {}, { allowInvalid: true })
      await flushAsyncWork()

      expect(mockGetChannelForMember).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("deduplicates the same user and scope inside three seconds and accepts the boundary", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "channel-1", serverId: "server-1" })
      mockResolveScopeMemberUserIds.mockResolvedValue(["sender-1", "recipient-1"])
      const ws = createAuthUserSocket("sender-1")
      const now = vi.spyOn(Date, "now")

      now.mockReturnValue(10_000)
      await sendTyping(durable, ws, "channel-1")
      await flushAsyncWork()

      now.mockReturnValue(12_999)
      await sendTyping(durable, ws, "channel-1")
      await flushAsyncWork()
      expect(mockStubFetch).toHaveBeenCalledTimes(1)

      now.mockReturnValue(13_000)
      await sendTyping(durable, ws, "channel-1")
      await flushAsyncWork()
      expect(mockStubFetch).toHaveBeenCalledTimes(2)
    })

    it("refreshes continuous typing before receiver expiry without sharing a user or scope gate", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockImplementation(async (_db, channelId: string) => ({ id: channelId, serverId: "server-1" }))
      mockResolveScopeMemberUserIds.mockResolvedValue(["recipient-1"])
      const first = createAuthUserSocket("sender-1", { sessionId: "test-sender-1" })
      const other = createAuthUserSocket("sender-2", { sessionId: "test-sender-2" })
      let timestamp = 10_000
      vi.spyOn(Date, "now").mockImplementation(() => timestamp)
      const deliveries: Array<{ at: number; channelId: string; userId: string }> = []

      const start = async (ws: MockWebSocket, channelId: string) => {
        const before = mockStubFetch.mock.calls.length
        await sendTyping(durable, ws, channelId)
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
      const main = deliveries.filter((event) => event.channelId === "channel-1" && event.userId === "sender-1")
      expect(main.map((event) => event.at)).toEqual([10_000, 13_000, 16_000, 19_000])
      expect(main.at(-1)!.at - main[0]!.at).toBeGreaterThan(8_000)
      for (let index = 1; index < main.length; index++) {
        expect(main[index]!.at - main[index - 1]!.at).toBeLessThan(8_000)
      }
    })

    it("prunes only all-stale typing scopes after the map grows beyond two hundred", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue(null)
      const ws = createAuthUserSocket("sender-1")
      let timestamp = 100_000
      vi.spyOn(Date, "now").mockImplementation(() => timestamp)

      for (let index = 0; index < 200; index++) {
        await sendTyping(durable, ws, `stale-${index}`)
      }
      timestamp = 140_001
      await sendTyping(durable, ws, "current")

      const typingDedup = (durable as unknown as { typingDedup: Map<string, Map<string, number>> }).typingDedup
      expect([...typingDedup.keys()]).toEqual(["current"])
      expect(typingDedup.get("current")?.get("sender-1")).toBe(140_001)
    })

    it("does not fan out or broadcast when sender is not a member of the target channel", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValueOnce(null)
      const ws = createAuthUserSocket("attacker")

      await sendTyping(durable, ws, "chan-private")
      await flushAsyncWork()

      expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "chan-private", "attacker")
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      expect(mockListMembers).not.toHaveBeenCalled()
      expect((env.WS_DO as any).get).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("routes server-channel typing via the channel room DO without querying full membership", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValueOnce({ id: "chan-1", serverId: "server-1" })
      const ws = createAuthUserSocket("sender-1")

      await sendTyping(durable, ws, "chan-1")
      await flushAsyncWork()

      expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "chan-1", "sender-1")
      expect(mockResolveScopeMemberUserIds).not.toHaveBeenCalled()
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      expect((env.WS_DO as any).idFromName).toHaveBeenCalledWith("room:channel:chan-1")
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
    })

    it("private channel: routes typing to the channel room DO without listing all members", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValueOnce({ id: "chan-p", serverId: "server-1" })
      const ws = createAuthUserSocket("sender-1")

      await sendTyping(durable, ws, "chan-p")
      await flushAsyncWork()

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
      const ws = createAuthUserSocket("sender-1")

      await sendTyping(durable, ws, "t-1")
      await flushAsyncWork()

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
      vi.spyOn(Date, "now").mockImplementation(() => clock)
      const ws = createAuthUserSocket("sender-1")

      await sendTyping(durable, ws, "t-1")
      await flushAsyncWork()
      expect(mockStubFetch).toHaveBeenCalledTimes(1)

      mockIsThreadParticipant.mockResolvedValue(false)
      clock += 10_000
      await sendTyping(durable, ws, "t-1")
      await flushAsyncWork()
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      expect(mockIsThreadParticipant).toHaveBeenCalledTimes(2)

      await sendTyping(durable, ws, "t-1", "stop")
      await flushAsyncWork()
      expect(mockStubFetch).toHaveBeenCalledTimes(2)

      mockIsThreadParticipant.mockResolvedValue(true)
      clock += 10_000
      await sendTyping(durable, ws, "t-1")
      await flushAsyncWork()
      expect(mockStubFetch).toHaveBeenCalledTimes(3)
      expect(mockIsThreadParticipant).toHaveBeenCalledTimes(3)
      expect(mockD1WithSession).toHaveBeenCalledWith("first-primary")

      const bodies = await readStubFetchBodies<{ event: { type: string } }>()
      expect(bodies.map((body) => body.event.type)).toEqual([
        "community:typing.start",
        "community:typing.stop",
        "community:typing.start",
      ])
    })

    it("does not fan out when sender is not a participant of the target DM", async () => {
      const { durable, env } = createDO()
      // A DM is a type=dm channel now; a non-member sender can't see it, so
      // getChannelForMember returns null and fanOutTyping bails.
      mockGetChannelForMember.mockResolvedValueOnce(null)
      const ws = createAuthUserSocket("attacker")

      await sendTyping(durable, ws, "dm-1")
      await flushAsyncWork()

      expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "dm-1", "attacker")
      expect((env.WS_DO as any).get).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("does not fan out typing start or stop when sender lacks channel write permission (read or none)", async () => {
      const { durable, env } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "ch-ro", serverId: "srv-1", type: "text" })
      mockCanUserWriteChannel.mockResolvedValue(false)
      const ws = createAuthUserSocket("bot-readonly")

      await sendTyping(durable, ws, "ch-ro", "start")
      await sendTyping(durable, ws, "ch-ro", "stop")
      await flushAsyncWork()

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
      const ws = createAuthUserSocket("alice")

      await sendTyping(durable, ws, "dm-1")
      await flushAsyncWork()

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
      const ws = createAuthUserSocket("alice")

      await sendTyping(durable, ws, "dm-1", "start")
      await sendTyping(durable, ws, "dm-1", "stop")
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
      const ws = createAuthUserSocket("alice")

      await sendTyping(durable, ws, "dm-1")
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
      const ws = createAuthUserSocket("sender-1")

      await sendTyping(durable, ws, "chan-1")
      await flushAsyncWork()

      expect(mockGetChannelForMember).toHaveBeenCalledTimes(2)
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      const [body] = await readStubFetchBodies()
      expect(body).toEqual({
        senderUserId: "sender-1",
        event: { type: "community:typing.start", channelId: "chan-1", userId: "sender-1" },
      })
    })

    it("rejects non-string channelId on typing.start and typing.stop before touching D1 or typingDedup", async () => {
      const { durable } = createDO()
      const ws = createAuthUserSocket("sender-1")

      for (const badChannelId of [123, { id: "ch" }, ["ch"], ""]) {
        await sendTyping(durable, ws, badChannelId, "start", {}, { allowInvalid: true })
        await sendTyping(durable, ws, badChannelId, "stop", {}, { allowInvalid: true })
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
          event: { type: "community:typing.start", channelId: "chan-1", userId: "sender-1" },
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
      const ws = createAuthUserSocket("sender-1")

      await sendTyping(durable, ws, "chan-1", "start")
      await sendTyping(durable, ws, "chan-1", "stop")

      expect(mockLogWarn).toHaveBeenCalledWith("community:typing.start fan-out failed", {
        err: "Error: D1 unavailable",
      })
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
      const [body] = await readStubFetchBodies()
      expect(body).toEqual({
        senderUserId: "sender-1",
        event: { type: "community:typing.stop", channelId: "chan-1", userId: "sender-1" },
      })
    })

    it("rejects typing.stop before authentication", async () => {
      const { durable } = createDO()
      const ws = createUserSocket({ userId: "sender-1", authenticated: false })

      await sendTyping(durable, ws, "chan-1", "stop")
      await flushAsyncWork()

      expect(ws.close).toHaveBeenCalledWith(1008, "Not authenticated")
      expect(mockGetChannelForMember).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("consumes a typing.stop without a channel and does not fan out", async () => {
      const { durable } = createDO()
      const ws = createAuthUserSocket("sender-1")

      await sendTyping(durable, ws, undefined, "stop", {}, { allowInvalid: true })
      await flushAsyncWork()

      expect(mockGetChannelForMember).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("preserves typingDedup across typing.stop while keeping stop fan-out membership-authorized", async () => {
      const { durable, env } = createDO()
      const typingDedup = (durable as unknown as { typingDedup: Map<string, Map<string, number>> }).typingDedup
      typingDedup.set("chan-1", new Map([["other-1", 11_000]]))
      typingDedup.set("chan-2", new Map([["sender-1", 12_000]]))
      mockGetChannelForMember.mockResolvedValue({ id: "chan-1", serverId: "server-1" })
      mockResolveScopeMemberUserIds.mockResolvedValue(["sender-1", "recipient-1"])
      vi.spyOn(Date, "now").mockReturnValue(10_000)
      const ws = createAuthUserSocket("sender-1", { sessionValidUntil: 60_000 })

      await sendTyping(durable, ws, "chan-1", "start")
      await flushAsyncWork()
      mockStubFetch.mockClear()

      await sendTyping(durable, ws, "chan-1", "stop", { userId: "spoofed-user" }, { allowInvalid: true })
      await flushAsyncWork()

      expect(typingDedup.get("chan-1")).toEqual(new Map([["other-1", 11_000], ["sender-1", 10_000]]))
      expect(typingDedup.get("chan-2")).toEqual(new Map([["sender-1", 12_000]]))
      expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "chan-1", "sender-1")
      expect((env.WS_DO as any).idFromName).toHaveBeenCalledWith("room:channel:chan-1")
      const [body] = await readStubFetchBodies()
      expect(body).toEqual({
        senderUserId: "sender-1",
        event: { type: "community:typing.stop", channelId: "chan-1", userId: "sender-1" },
      })
    })

    it("short-circuits typing.stop without prior active typing.start (zero D1 / zero room fan-out) while preserving start->stop", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "chan-1", serverId: "server-1" })
      const ws = createAuthUserSocket("sender-1")

      for (let i = 0; i < 10; i += 1) {
        await sendTyping(durable, ws, "chan-1", "stop")
      }
      await flushAsyncWork()
      expect(mockGetChannelForMember).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()

      await sendTyping(durable, ws, "chan-1", "start")
      await sendTyping(durable, ws, "chan-1", "stop")
      // Rapid alternating start/stop inside typingDedupMs must not re-arm active typing
      for (let i = 0; i < 5; i += 1) {
        await sendTyping(durable, ws, "chan-1", "start")
        await sendTyping(durable, ws, "chan-1", "stop")
      }
      await flushAsyncWork()
      const frames = await readStubFetchBodies<{ event: { type: string } }>()
      expect(frames.map((frame) => frame.event.type)).toEqual([
        "community:typing.start",
        "community:typing.stop",
      ])
    })

    it("does not fan out a typing.stop from a non-member", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue(null)
      const ws = createAuthUserSocket("attacker")

      await sendTyping(durable, ws, "chan-private", "start")
      await sendTyping(durable, ws, "chan-private", "stop")
      await flushAsyncWork()

      expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "chan-private", "attacker")
      expect(mockResolveChannelRecipientUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("serializes a delayed start-stop sequence and throttles immediate start within window", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "chan-1", serverId: "server-1" })
      mockResolveScopeMemberUserIds.mockResolvedValue(["sender-1", "recipient-1"])
      const ws = createAuthUserSocket("sender-1")
      let releaseFirstFetch!: () => void
      mockStubFetch.mockImplementationOnce(() => new Promise<Response>((resolve) => {
        releaseFirstFetch = () => resolve(new Response(null, { status: 200 }))
      }))
      const now = vi.spyOn(Date, "now").mockReturnValue(10_000)

      const deliveries = (["start", "stop", "start"] as const).map((kind) => sendTyping(durable, ws, "chan-1", kind))
      await flushAsyncWork()
      expect(mockStubFetch).toHaveBeenCalledTimes(1)
      releaseFirstFetch()
      await Promise.all(deliveries)

      const frames = await readStubFetchBodies<{ event: { type: string } }>()
      expect(frames.map((frame) => frame.event.type)).toEqual([
        "community:typing.start",
        "community:typing.stop",
      ])

      now.mockReturnValue(10_000 + TYPING_INDICATOR_THROTTLE_MS)
      await sendTyping(durable, ws, "chan-1", "start")
      await flushAsyncWork()
      expect(mockStubFetch).toHaveBeenCalledTimes(3)
    })

    it("ignores an out-of-order earlier focus.set so it never unregisters the newer focused channel", async () => {
      const { durable, getWebSockets, env } = createDO()
      const ws = createAuthUserSocket("viewer-1")
      getWebSockets.mockReturnValue([ws])

      let releaseOldChannelLookup!: () => void
      mockListReadableChannelsForUser
        .mockImplementationOnce(() => new Promise((resolve) => {
          releaseOldChannelLookup = () => resolve([{ id: "ch_old", serverId: "srv_1", parentChannelId: null }])
        }))
        .mockResolvedValueOnce([{ id: "ch_new", serverId: "srv_1", parentChannelId: null }])

      const firstFocus = sendFocusSet(durable, ws, "srv_1", ["ch_old"])
      const secondFocus = sendFocusSet(durable, ws, "srv_1", ["ch_new"])

      await secondFocus
      releaseOldChannelLookup()
      await firstFocus

      const attachment = ws.deserializeAttachment() as { focusedServerId?: string | null; focusedChannelIds?: string[] }
      expect(attachment.focusedServerId).toBe("srv_1")
      expect(attachment.focusedChannelIds).toEqual(["ch_new"])

      const idCalls = (env.WS_DO as any).idFromName.mock.calls.map((c: unknown[]) => c[0])
      expect(idCalls).toContain("room:channel:ch_new")
      expect(idCalls).not.toContain("room:channel:ch_old")

      const focusPayloads = await readStubFetchBodies<{ userId: string; active: boolean }>("/room/focus")
      expect(focusPayloads.every((payload) => payload.active === true)).toBe(true)
    })

    it("does not register rooms for a focus.set that completes after the socket closes", async () => {
      const { durable, getWebSockets } = createDO()
      const ws = createAuthUserSocket("viewer-1")
      getWebSockets.mockReturnValue([ws])

      let releaseLookup!: () => void
      mockListReadableChannelsForUser.mockImplementationOnce(() => new Promise((resolve) => {
        releaseLookup = () => resolve([{ id: "ch_late", serverId: "srv_1", parentChannelId: null }])
      }))

      const pendingFocus = sendFocusSet(durable, ws, "srv_1", ["ch_late"])
      await flushAsyncWork()
      await durable.webSocketClose(ws as any, 1000, "closed", true)
      releaseLookup()
      await pendingFocus

      expect(await readStubFetchCalls("/room/focus")).toHaveLength(0)
    })

    it("caches positive server-channel typing auth within 20s TTL (0 D1 calls on warm hits) and invalidates immediately on role demotion & ownership transfer", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "ch-warm", serverId: "srv-1", type: "text" })
      mockCanUserWriteChannel.mockResolvedValue(true)
      let clock = 20_000
      vi.spyOn(Date, "now").mockImplementation(() => clock)
      const ws = createAuthUserSocket("sender-warm", { sessionValidUntil: clock + 600_000 })

      for (let i = 0; i < 4; i += 1) {
        await sendTyping(durable, ws, "ch-warm", "start")
        await sendTyping(durable, ws, "ch-warm", "stop")
        clock += 4_000
      }
      await flushAsyncWork()
      expect(mockGetChannelForMember).toHaveBeenCalledTimes(1)
      expect(mockCanUserWriteChannel).toHaveBeenCalledTimes(1)

      // Role demotion control event delivered to User DO must invalidate typing cache immediately
      await postCommunityBroadcast(durable, "sender-warm", {
        type: "community:member.update",
        serverId: "srv-1",
        memberId: "sm-warm",
        userId: "sender-warm",
        changes: { role: "member" },
      })
      mockCanUserWriteChannel.mockResolvedValueOnce(false)
      mockStubFetch.mockClear()
      await sendTyping(durable, ws, "ch-warm", "start")
      await flushAsyncWork()
      expect(mockCanUserWriteChannel).toHaveBeenCalledTimes(2)
      expect(mockStubFetch).not.toHaveBeenCalled()

      // Re-warm cache, then server ownership transfer must also invalidate immediately
      mockCanUserWriteChannel.mockResolvedValue(true)
      clock += 4_000
      await sendTyping(durable, ws, "ch-warm", "start")
      await flushAsyncWork()
      expect(mockCanUserWriteChannel).toHaveBeenCalledTimes(3)

      await postCommunityBroadcast(durable, "sender-warm", {
        type: "community:server.update",
        serverId: "srv-1",
        changes: { ownerId: "new-owner" },
      })
      mockCanUserWriteChannel.mockResolvedValueOnce(false)
      mockStubFetch.mockClear()
      clock += 4_000
      await sendTyping(durable, ws, "ch-warm", "start")
      await flushAsyncWork()
      expect(mockCanUserWriteChannel).toHaveBeenCalledTimes(4)
      expect(mockStubFetch).not.toHaveBeenCalled()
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
      vi.spyOn(Date, "now").mockImplementation(() => clock)
      const ws = createAuthUserSocket("alice", { sessionValidUntil: clock + 600_000 })

      // Alice types while friends -> succeeds
      await sendTyping(durable, ws, "dm-self-unfriend")
      await flushAsyncWork()
      expect(mockStubFetch).toHaveBeenCalledTimes(1)

      // Alice unfriends Bob: no community:friend.remove is broadcast to Alice's DO
      mockAreFriends.mockResolvedValue(false)
      mockStubFetch.mockClear()
      clock += 4_000
      await sendTyping(durable, ws, "dm-self-unfriend")
      await flushAsyncWork()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("uses primary D1 for focus.set server membership and serializes eviction against in-flight focus.set", async () => {
      const { context } = createPresenceDomain()
      const ws = createAuthUserSocket("u-kicked", { sessionId: "sess-1" })
      const state = ws.deserializeAttachment() as any
      ;(context.ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      let resolveMember!: (val: { id: string } | null) => void
      mockGetMember.mockImplementationOnce(() => new Promise((resolve) => { resolveMember = resolve }))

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
      for (const body of await readStubFetchBodies<{ focused?: boolean }>()) {
        expect(body.focused).not.toBe(true)
      }
    })

    it("caps typingDedup map size at 200 distinct scopes", async () => {
      const { durable } = createDO()
      mockGetChannelForMember.mockResolvedValue({ id: "ch-cap", serverId: "srv-1", type: "text" })
      mockGetChannelType.mockResolvedValue("text")
      mockCanUserWriteChannel.mockResolvedValue(true)

      vi.spyOn(Date, "now").mockReturnValue(80_000)
      const ws = createAuthUserSocket("u-spam", { sessionValidUntil: 680_000 })

      for (let i = 0; i < 230; i += 1) {
        await sendTyping(durable, ws, `ch-cap-${i}`)
      }
      await flushAsyncWork()
      expect((durable as unknown as { typingDedup: Map<string, unknown> }).typingDedup.size).toBeLessThanOrEqual(200)
    })

    it("evicts focusedChannelIds on permission denial, child thread, D1 error, multi-tab; skips no-ops", async () => {
      type ReadableRow = { id: string; serverId: string | null; parentChannelId: string | null }
      const evictScenarios: ReadonlyArray<{
        label: string
        focused: string[]
        event: Record<string, unknown>
        readableAfter?: ReadableRow[]
        d1Error?: Error
        expectedRemaining: string[]
        expectD1Call: boolean
        expectedUnsubCount: number
      }> = [
        {
          label: "permission=none evicts parent and denied child thread",
          focused: ["ch-parent", "ch-child-thread"],
          event: {
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:channel.permission.change",
            serverId: "srv-1",
            channelId: "ch-parent",
            userId: "u-revoked",
            permission: "none",
          },
          readableAfter: [],
          expectedRemaining: [],
          expectD1Call: true,
          expectedUnsubCount: 2,
        },
        {
          label: "permission cleared -> D1 denies",
          focused: ["ch-denied"],
          event: {
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:channel.permission.change",
            serverId: "srv-1",
            channelId: "ch-denied",
            userId: "u-revoked",
            permission: null,
          },
          readableAfter: [],
          expectedRemaining: [],
          expectD1Call: true,
          expectedUnsubCount: 1,
        },
        {
          label: "member.update role demotion -> D1 denies",
          focused: ["ch-denied"],
          event: {
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:member.update",
            serverId: "srv-1",
            userId: "u-revoked",
            changes: { role: "member" },
          },
          readableAfter: [],
          expectedRemaining: [],
          expectD1Call: true,
          expectedUnsubCount: 1,
        },
        {
          label: "D1 error during recheck fails closed and evicts focused channel",
          focused: ["ch-denied"],
          event: {
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:member.update",
            serverId: "srv-1",
            userId: "u-revoked",
            changes: { role: "member" },
          },
          d1Error: new Error("D1 unavailable"),
          expectedRemaining: [],
          expectD1Call: true,
          expectedUnsubCount: 1,
        },
        {
          label: "permission grant read -> no-op (0 D1 calls)",
          focused: ["ch-denied"],
          event: {
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:channel.permission.change",
            serverId: "srv-1",
            channelId: "ch-denied",
            userId: "u-revoked",
            permission: "read",
          },
          expectedRemaining: ["ch-denied"],
          expectD1Call: false,
          expectedUnsubCount: 0,
        },
        {
          label: "permission grant write -> no-op (0 D1 calls)",
          focused: ["ch-denied"],
          event: {
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:channel.permission.change",
            serverId: "srv-1",
            channelId: "ch-denied",
            userId: "u-revoked",
            permission: "write",
          },
          expectedRemaining: ["ch-denied"],
          expectD1Call: false,
          expectedUnsubCount: 0,
        },
        {
          label: "other-user member.update -> no-op (0 D1 calls)",
          focused: ["ch-denied"],
          event: {
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:member.update",
            serverId: "srv-1",
            userId: "u-someone-else",
            changes: { role: "member" },
          },
          expectedRemaining: ["ch-denied"],
          expectD1Call: false,
          expectedUnsubCount: 0,
        },
        {
          label: "nickname-only member.update -> no-op (0 D1 calls)",
          focused: ["ch-denied"],
          event: {
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:member.update",
            serverId: "srv-1",
            userId: "u-revoked",
            changes: { nickname: "Renamed" },
          },
          expectedRemaining: ["ch-denied"],
          expectD1Call: false,
          expectedUnsubCount: 0,
        },
        {
          label: "server.update ownerId -> no-op (0 D1 calls, handled by targeted MEMBER_UPDATE)",
          focused: ["ch-denied"],
          event: {
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            type: "community:server.update",
            serverId: "srv-1",
            changes: { ownerId: "u-new-owner" },
          },
          expectedRemaining: ["ch-denied"],
          expectD1Call: false,
          expectedUnsubCount: 0,
        },
      ]

      for (const scenario of evictScenarios) {
        mockStubFetch.mockClear()
        mockListReadableChannelsForUser.mockClear()
        const { context } = createPresenceDomain()
        const ws = createAuthUserSocket("u-revoked", {
          sessionId: "sess-rev",
          focusedServerId: "srv-1",
          focusedChannelIds: [...scenario.focused],
        })
        ;(context.ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
        if (scenario.d1Error) {
          mockListReadableChannelsForUser.mockRejectedValueOnce(scenario.d1Error)
        } else if (scenario.readableAfter) {
          mockListReadableChannelsForUser.mockResolvedValueOnce(scenario.readableAfter)
        }

        await evictRevokedFocusForControlEvents(context, "u-revoked", [scenario.event as any])

        const attachment = ws.deserializeAttachment() as { focusedChannelIds?: string[] }
        const unsubBodies = (await readStubFetchBodies<{ userId?: string; active?: boolean }>("/room/focus"))
          .filter((body) => body.userId === "u-revoked" && body.active === false)
        expect(attachment.focusedChannelIds, scenario.label).toEqual(scenario.expectedRemaining)
        expect(unsubBodies, scenario.label).toHaveLength(scenario.expectedUnsubCount)
        if (scenario.expectD1Call) {
          expect(mockListReadableChannelsForUser, scenario.label).toHaveBeenCalledTimes(1)
        } else {
          expect(mockListReadableChannelsForUser, scenario.label).not.toHaveBeenCalled()
        }
      }

      // Multi-tab eviction: both tabs lose ch-denied, room:channel:ch-denied unsubscribed once
      mockStubFetch.mockClear()
      mockListReadableChannelsForUser.mockClear()
      const { context } = createPresenceDomain()
      const tab1 = createAuthUserSocket("u-revoked", {
        sessionId: "sess-tab-1",
        focusedServerId: "srv-1",
        focusedChannelIds: ["ch-denied", "ch-kept"],
      })
      const tab2 = createAuthUserSocket("u-revoked", {
        sessionId: "sess-tab-2",
        focusedServerId: "srv-1",
        focusedChannelIds: ["ch-denied"],
      })
      ;(context.ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([tab1, tab2])
      mockListReadableChannelsForUser.mockResolvedValueOnce([
        { id: "ch-kept", serverId: "srv-1", parentChannelId: null },
      ])

      await evictRevokedFocusForControlEvents(context, "u-revoked", [{
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:channel.permission.change",
        serverId: "srv-1",
        channelId: "ch-denied",
        userId: "u-revoked",
        permission: "none",
      } as any])

      expect((tab1.deserializeAttachment() as { focusedChannelIds?: string[] }).focusedChannelIds)
        .toEqual(["ch-kept"])
      expect((tab2.deserializeAttachment() as { focusedChannelIds?: string[] }).focusedChannelIds)
        .toEqual([])
      const multiTabUnsubs = (await readStubFetchBodies<{ userId?: string; active?: boolean }>("/room/focus"))
        .filter((body) => body.userId === "u-revoked" && body.active === false)
      expect(multiTabUnsubs).toHaveLength(1)
    })
  })
})
