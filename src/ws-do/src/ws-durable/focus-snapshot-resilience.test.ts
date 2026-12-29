import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  cleanupHarness,
  createDO,
  createUserSocket,
  mockGetMember,
  mockListReadableChannelsForUser,
  mockListServerBotPresenceAndStatuses,
  mockStubFetch,
  resetHarness,
} from "./test-harness"
import { ChannelAccessCache } from "./channel-access-cache"
import { createScopeRoomState } from "./scope-room"
import { handleClientFocusSet, unregisterSocketFocus } from "./presence-typing"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_FOCUS_SET_EVENT, createLogger, WS_EVENTS } from "@alook/shared"

function createFocusContext() {
  const { ctx, env, getWebSockets } = createDO()
  return {
    getWebSockets,
    context: {
      ctx,
      env,
      log: createLogger({ service: "focus-resilience-test" }),
      typingDedup: new Map(),
      typingFanoutChains: new Map(),
      typingDedupMs: 5_000,
      subrequestBatchSize: 16,
      channelAccessCache: new ChannelAccessCache(),
      scopeRoom: createScopeRoomState(),
    },
  }
}

describe("handleClientFocusSet transient D1 / DO failure resilience", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  function sentEvents(ws: ReturnType<typeof createUserSocket>): Array<Record<string, unknown>> {
    return ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>)
  }

  it("omits server scope and botStatuses when listServerBotPresenceAndStatuses rejects so running bots are never wiped", async () => {
    const { context, getWebSockets } = createFocusContext()
    const ws = createUserSocket({ userId: "user_viewer", communityContract: BUSINESS_SCHEMA_VERSION })
    getWebSockets.mockReturnValue([ws])
    mockGetMember.mockResolvedValue({ id: "mem_viewer" })
    mockListReadableChannelsForUser.mockResolvedValue([{ id: "ch_1" }])
    mockListServerBotPresenceAndStatuses.mockRejectedValueOnce(new Error("D1_ERROR: transient"))
    mockStubFetch.mockImplementation(async (req: Request) => {
      const body = await req.json() as { includeSnapshot?: boolean }
      if (body.includeSnapshot) {
        return Response.json({ ok: true, onlineUserIds: ["human_peer"] })
      }
      return Response.json({ ok: true })
    })

    const result = handleClientFocusSet(context, ws as never, ws.deserializeAttachment() as never, {
      type: COMMUNITY_FOCUS_SET_EVENT,
      serverId: "srv_1",
      channelIds: ["ch_1"],
    })
    await result

    const events = sentEvents(ws)
    const presenceFrames = events.filter((e) => e.type === WS_EVENTS.PRESENCE_SNAPSHOT)
    expect(presenceFrames).toHaveLength(1)
    expect(presenceFrames[0]).toMatchObject({
      type: WS_EVENTS.PRESENCE_SNAPSHOT,
      onlineUserIds: ["human_peer"],
    })
    expect(presenceFrames[0]).not.toHaveProperty("scope")
    expect(presenceFrames[0]).not.toHaveProperty("botStatuses")
    expect(presenceFrames[0]).not.toHaveProperty("scopeUserIds")
  })

  it("skips PRESENCE_SNAPSHOT when /room/focus returns 503", async () => {
    const { context, getWebSockets } = createFocusContext()
    const ws = createUserSocket({ userId: "user_viewer", communityContract: BUSINESS_SCHEMA_VERSION })
    getWebSockets.mockReturnValue([ws])
    mockGetMember.mockResolvedValue({ id: "mem_viewer" })
    mockListReadableChannelsForUser.mockResolvedValue([{ id: "ch_1" }])
    mockListServerBotPresenceAndStatuses.mockResolvedValue({
      botUserIds: ["bot_1"],
      onlineBotUserIds: ["bot_1"],
      botStatuses: [{ userId: "bot_1", statusEmoji: "⚡", statusText: "Working on it" }],
    })
    mockStubFetch.mockImplementation(async () => (
      Response.json({ error: "scope room storage unavailable" }, { status: 503 })
    ))

    const result = handleClientFocusSet(context, ws as never, ws.deserializeAttachment() as never, {
      type: COMMUNITY_FOCUS_SET_EVENT,
      serverId: "srv_1",
      channelIds: ["ch_1"],
    })
    await result

    const events = sentEvents(ws)
    expect(events.filter((e) => e.type === WS_EVENTS.PRESENCE_SNAPSHOT)).toEqual([])

    // Failed focus IDs must roll back from socket attachment so an immediate retry succeeds without waiting 8m.
    const afterFailure = ws.deserializeAttachment() as { focusedServerId?: string | null; focusedChannelIds?: string[] }
    expect(afterFailure.focusedServerId).toBeNull()
    expect(afterFailure.focusedChannelIds).toEqual([])

    mockStubFetch.mockImplementation(async (req: Request) => {
      const body = await req.json() as { includeSnapshot?: boolean }
      return body.includeSnapshot
        ? Response.json({ ok: true, onlineUserIds: ["human_peer"] })
        : Response.json({ ok: true })
    })
    await handleClientFocusSet(context, ws as never, ws.deserializeAttachment() as never, {
      type: COMMUNITY_FOCUS_SET_EVENT,
      serverId: "srv_1",
      channelIds: ["ch_1"],
    })
    const retryEvents = sentEvents(ws)
    const serverSnap = retryEvents.find((e) => e.type === WS_EVENTS.PRESENCE_SNAPSHOT && e.scope === "server")
    expect(serverSnap).toMatchObject({
      onlineUserIds: ["bot_1", "human_peer"],
      scope: "server",
      serverId: "srv_1",
      // Server scopeUserIds carries bot IDs only (not duplicating human onlineUserIds).
      scopeUserIds: ["bot_1"],
    })
  })

  it("throttles rapid focus.set floods per socket before hitting D1 or Room DOs", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-22T02:00:00Z"))
    try {
      const { context, getWebSockets } = createFocusContext()
      const ws = createUserSocket({ userId: "user_flood", communityContract: BUSINESS_SCHEMA_VERSION })
      getWebSockets.mockReturnValue([ws])
      mockGetMember.mockResolvedValue({ id: "mem_flood" })
      mockListReadableChannelsForUser.mockImplementation(async (_db: unknown, _uid: string, ids: string[]) =>
        ids.map((id) => ({ id })),
      )
      mockListServerBotPresenceAndStatuses.mockResolvedValue({
        botUserIds: [],
        onlineBotUserIds: [],
        botStatuses: [],
      })
      mockStubFetch.mockImplementation(async () => Response.json({ ok: true, onlineUserIds: [] }))

      for (let i = 0; i < 30; i += 1) {
        await handleClientFocusSet(context, ws as never, ws.deserializeAttachment() as never, {
          type: COMMUNITY_FOCUS_SET_EVENT,
          serverId: `srv_${i % 2}`,
          channelIds: [`ch_${i}`],
        })
      }

      // Immediate executions are capped at 10 per 2s window, while the latest focus is coalesced for trailing apply
      expect(mockGetMember.mock.calls.length).toBeLessThanOrEqual(10)
      expect(mockGetMember.mock.calls.length).toBeGreaterThan(0)

      const callsAtCap = mockGetMember.mock.calls.length
      await vi.advanceTimersByTimeAsync(2_100)
      expect(mockGetMember.mock.calls.length).toBe(callsAtCap + 1)
      expect(ws.deserializeAttachment()).toMatchObject({
        focusedServerId: "srv_1",
        focusedChannelIds: ["ch_29"],
      })

      // Subsequent burst cancelled on unregisterSocketFocus must not flush after disconnect
      for (let i = 0; i < 15; i += 1) {
        await handleClientFocusSet(context, ws as never, ws.deserializeAttachment() as never, {
          type: COMMUNITY_FOCUS_SET_EVENT,
          serverId: "srv_disconnect",
          channelIds: [`ch_d_${i}`],
        })
      }
      const callsBeforeClose = mockGetMember.mock.calls.length
      await unregisterSocketFocus(context, ws as never, ws.deserializeAttachment() as never)
      await vi.advanceTimersByTimeAsync(2_500)
      expect(mockGetMember.mock.calls.length).toBe(callsBeforeClose)
    } finally {
      vi.useRealTimers()
    }
  })

  it("passes state.userId to listServerBotPresenceAndStatuses so owner retains own hidden bot Working status on server focus", async () => {
    const { context, getWebSockets } = createFocusContext()
    const ws = createUserSocket({ userId: "owner_1", communityContract: BUSINESS_SCHEMA_VERSION })
    getWebSockets.mockReturnValue([ws])
    mockGetMember.mockResolvedValue({ id: "mem_owner" })
    mockListReadableChannelsForUser.mockResolvedValue([{ id: "ch_1" }])
    mockListServerBotPresenceAndStatuses.mockResolvedValueOnce({
      botUserIds: ["bot_own_hidden", "bot_other_hidden"],
      visibleBotUserIds: ["bot_own_hidden"],
      onlineBotUserIds: ["bot_own_hidden", "bot_other_hidden"],
      botStatuses: [{ userId: "bot_own_hidden", statusEmoji: "⚡", statusText: "Working on it" }],
    })
    mockStubFetch.mockImplementation(async (req: Request) => {
      const body = (await req.json()) as { includeSnapshot?: boolean }
      if (body.includeSnapshot) {
        return Response.json({ ok: true, onlineUserIds: ["owner_1"] })
      }
      return Response.json({ ok: true })
    })

    await handleClientFocusSet(context, ws as never, ws.deserializeAttachment() as never, {
      type: COMMUNITY_FOCUS_SET_EVENT,
      serverId: "srv_hidden",
      channelIds: ["ch_1"],
    })

    expect(mockListServerBotPresenceAndStatuses).toHaveBeenCalledWith(
      expect.anything(),
      "srv_hidden",
      "owner_1",
    )
    const presenceFrame = sentEvents(ws).find((e) => e.type === WS_EVENTS.PRESENCE_SNAPSHOT)
    expect(presenceFrame).toMatchObject({
      type: WS_EVENTS.PRESENCE_SNAPSHOT,
      scope: "server",
      serverId: "srv_hidden",
      scopeUserIds: ["bot_own_hidden"],
      botStatuses: [{ userId: "bot_own_hidden", statusEmoji: "⚡", statusText: "Working on it" }],
    })
  })
})
