import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeHumanSession,
  makeMockDbServices,
  mockSharedDbQueries,
} from "../route-test-helpers"

vi.mock("../../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityBotAuditLog: {
    listOwnedBotActivityEvents: vi.fn(),
  },
  communityBot: {
    getBotOwnedBy: vi.fn(),
  },
  communityAgentInbox: {
    listAccessVisibleAnchorScopeForUser: vi.fn(),
  },
  communityMessageMark: {
    listMarksForUser: vi.fn(),
  },
  communityChannel: {
    getChannelsByIds: vi.fn(),
    getChannel: vi.fn(),
    getChannelForMember: vi.fn(),
  },
  communityServer: {
    getServersByIds: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
  },
  communityNotificationSetting: {
    getChannelSetting: vi.fn(),
    setChannelLevel: vi.fn(),
    removeChannelOverride: vi.fn(),
    getServerSetting: vi.fn(),
    setServerLevel: vi.fn(),
    removeServerOverride: vi.fn(),
  },
}))

vi.mock("@alook/shared/messaging-kernel", () => mockMessagingKernelFromLegacyQueries(q))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "bots-telemetry-test-secret"
const req = createRouteRequester(app, SECRET, { token: "tok_tel" })

describe("community bots audit-log, marks, and notification override routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ sessionId: "sess-1", userId: "owner-1", email: "owner@example.com" }),
    )
  })

  it("serves GET /:id/audit-log with 404 for unowned bot and composite nextCursor", async () => {
    q.communityBotAuditLog.listOwnedBotActivityEvents.mockResolvedValueOnce(null)
    expect((await req.human("GET", "/api/community/bots/bot-1/audit-log")).status).toBe(404)

    q.communityBotAuditLog.listOwnedBotActivityEvents.mockResolvedValueOnce([
      { id: "ev-2", kind: "text", payload: JSON.stringify({ text: "hello" }), sessionId: "s1", launchId: "l1", createdAt: "2026-12-01T00:00:02.000Z" },
      { id: "ev-1", kind: "unknown_future_kind", payload: "not-json", sessionId: "s1", launchId: "l1", createdAt: "2026-12-01T00:00:01.000Z" },
    ])
    const page = await req.human("GET", "/api/community/bots/bot-1/audit-log?limit=2")
    expect(page.status).toBe(200)
    const body = (await page.json()) as {
      events: Array<{ id: string; payload: unknown }>
      nextCursor: { beforeCreatedAt: string; beforeId: string } | null
    }
    expect(body.events).toHaveLength(2)
    expect(body.events[1]?.payload).toBeNull()
    expect(body.nextCursor).toEqual({ beforeCreatedAt: "2026-12-01T00:00:01.000Z", beforeId: "ev-1" })
  })

  it("serves GET /:id/marks hydrated with channel, server, and author avatar fallback", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1" })
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValueOnce({ anchorChannelIds: ["ch-1"] })
    q.communityMessageMark.listMarksForUser.mockResolvedValueOnce([
      {
        mark: { id: "mk-1", channelId: "ch-1", note: "Check later", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
        message: { id: "msg-1", content: "Pinned note", seq: 7, createdAt: "2026-12-01T00:00:00.000Z" },
        author: { id: "u-2", name: "bob", image: null, avatarVersion: 0 },
      },
    ])
    q.communityChannel.getChannelsByIds.mockResolvedValueOnce([{ id: "ch-1", name: "general", serverId: "srv-1", parentChannelId: null }])
    q.communityServer.getServersByIds.mockResolvedValueOnce([{ id: "srv-1", name: "Home" }])

    const res = await req.human("GET", "/api/community/bots/bot-1/marks")
    expect(res.status).toBe(200)
    expect(q.communityAgentInbox.listAccessVisibleAnchorScopeForUser).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
    )
    const body = (await res.json()) as {
      marked: Array<{ server: string; channel: string; m: { authorAvatar: string; seq: number } }>
    }
    expect(body.marked[0]).toMatchObject({ server: "Home", channel: "general", m: { authorAvatar: "B", seq: 7 } })
  })

  it("serves GET/PUT/DELETE for channel and server notification overrides with auth before body parse", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
    const unownedPut = await req.human("PUT", "/api/community/bots/bot-1/notifications/channel/ch-1", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(unownedPut.status).toBe(404)

    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1" })
    q.communityChannel.getChannel.mockResolvedValue({ id: "ch-1", type: "text", serverId: "srv-1", parentChannelId: null })
    q.communityChannel.getChannelForMember.mockResolvedValue({ id: "ch-1", type: "text", serverId: "srv-1", parentChannelId: null })
    q.communityNotificationSetting.getChannelSetting.mockResolvedValueOnce({ level: "mentions" })
    q.communityNotificationSetting.setChannelLevel.mockResolvedValueOnce({ setting: { level: "all" } })
    q.communityMember.getMember.mockResolvedValue({ userId: "bot-1", role: "member" })
    q.communityNotificationSetting.getServerSetting.mockResolvedValueOnce({ level: "mute" })
    q.communityNotificationSetting.setServerLevel.mockResolvedValueOnce({ setting: { level: "mentions" } })

    const chGet = await req.human("GET", "/api/community/bots/bot-1/notifications/channel/ch-1")
    expect(chGet.status).toBe(200)
    await expect(chGet.json()).resolves.toEqual({ level: "mentions", serverId: "srv-1" })

    expect((await req.human("PUT", "/api/community/bots/bot-1/notifications/channel/ch-1", { body: { level: "all" } })).status).toBe(200)
    expect((await req.human("DELETE", "/api/community/bots/bot-1/notifications/channel/ch-1")).status).toBe(204)

    const srvGet = await req.human("GET", "/api/community/bots/bot-1/notifications/server/srv-1")
    expect(srvGet.status).toBe(200)
    await expect(srvGet.json()).resolves.toEqual({ level: "mute" })

    expect((await req.human("PUT", "/api/community/bots/bot-1/notifications/server/srv-1", { body: { level: "mentions" } })).status).toBe(200)
    expect((await req.human("DELETE", "/api/community/bots/bot-1/notifications/server/srv-1")).status).toBe(204)

    q.communityChannel.getChannel.mockResolvedValueOnce(null)
    q.communityChannel.getChannelForMember.mockResolvedValueOnce(null)
    const missingCh = await req.human("GET", "/api/community/bots/bot-1/notifications/channel/ch-missing")
    expect(missingCh.status).toBe(404)
    await expect(missingCh.json()).resolves.toMatchObject({ error: { domainCode: "channel_not_found" } })

    q.communityMember.getMember.mockResolvedValueOnce(null)
    const forbiddenSrv = await req.human("GET", "/api/community/bots/bot-1/notifications/server/srv-denied")
    expect(forbiddenSrv.status).toBe(403)
    await expect(forbiddenSrv.json()).resolves.toMatchObject({ error: { domainCode: "not_allowed" } })

    const badJson = await req.human("PUT", "/api/community/bots/bot-1/notifications/channel/ch-1", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(badJson.status).toBe(400)
    await expect(badJson.json()).resolves.toMatchObject({ error: { domainCode: "invalid_request_body" } })
  })
})
