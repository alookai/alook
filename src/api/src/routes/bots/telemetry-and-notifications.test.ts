import { beforeEach, describe, expect, it, vi } from "vitest"
import { createRouteRequester, makeHumanSession } from "../route-test-helpers"

const mockGetSessionWithUserByToken = vi.fn()
const mockListOwnedBotActivityEvents = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockListAccessVisibleAnchorScopeForUser = vi.fn()
const mockListMarksForUser = vi.fn()
const mockGetChannelsByIds = vi.fn()
const mockGetServersByIds = vi.fn()
const mockGetChannel = vi.fn()
const mockGetChannelForMember = vi.fn()
const mockGetMember = vi.fn()
const mockGetChannelSetting = vi.fn()
const mockSetChannelLevel = vi.fn()
const mockRemoveChannelOverride = vi.fn()
const mockGetServerSetting = vi.fn()
const mockSetServerLevel = vi.fn()
const mockRemoveServerOverride = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      },
      communityBotAuditLog: {
        ...actual.queries.communityBotAuditLog,
        listOwnedBotActivityEvents: (...args: unknown[]) =>
          mockListOwnedBotActivityEvents(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
      },
      communityAgentInbox: {
        ...actual.queries.communityAgentInbox,
        listAccessVisibleAnchorScopeForUser: (...args: unknown[]) =>
          mockListAccessVisibleAnchorScopeForUser(...args),
      },
      communityMessageMark: {
        ...actual.queries.communityMessageMark,
        listMarksForUser: (...args: unknown[]) => mockListMarksForUser(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        getChannelsByIds: (...args: unknown[]) => mockGetChannelsByIds(...args),
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        getChannelForMember: (...args: unknown[]) => mockGetChannelForMember(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        getServersByIds: (...args: unknown[]) => mockGetServersByIds(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
      },
      communityNotificationSetting: {
        ...actual.queries.communityNotificationSetting,
        getChannelSetting: (...args: unknown[]) => mockGetChannelSetting(...args),
        setChannelLevel: (...args: unknown[]) => mockSetChannelLevel(...args),
        removeChannelOverride: (...args: unknown[]) => mockRemoveChannelOverride(...args),
        getServerSetting: (...args: unknown[]) => mockGetServerSetting(...args),
        setServerLevel: (...args: unknown[]) => mockSetServerLevel(...args),
        removeServerOverride: (...args: unknown[]) => mockRemoveServerOverride(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "bots-telemetry-test-secret"
const req = createRouteRequester(app, SECRET, { token: "tok_tel" })

describe("community bots audit-log, marks, and notification override routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ sessionId: "sess-1", userId: "owner-1", email: "owner@example.com" }),
    )
  })

  it("serves GET /:id/audit-log with 404 for unowned bot and composite nextCursor", async () => {
    mockListOwnedBotActivityEvents.mockResolvedValueOnce(null)
    expect((await req.human("GET", "/api/community/bots/bot-1/audit-log")).status).toBe(404)

    mockListOwnedBotActivityEvents.mockResolvedValueOnce([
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
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot-1" })
    mockListAccessVisibleAnchorScopeForUser.mockResolvedValueOnce({ anchorChannelIds: ["ch-1"] })
    mockListMarksForUser.mockResolvedValueOnce([
      {
        mark: { id: "mk-1", channelId: "ch-1", note: "Check later", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
        message: { id: "msg-1", content: "Pinned note", seq: 7, createdAt: "2026-12-01T00:00:00.000Z" },
        author: { id: "u-2", name: "bob", image: null, avatarVersion: 0 },
      },
    ])
    mockGetChannelsByIds.mockResolvedValueOnce([{ id: "ch-1", name: "general", serverId: "srv-1", parentChannelId: null }])
    mockGetServersByIds.mockResolvedValueOnce([{ id: "srv-1", name: "Home" }])

    const res = await req.human("GET", "/api/community/bots/bot-1/marks")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      marked: Array<{ server: string; channel: string; m: { authorAvatar: string; seq: number } }>
    }
    expect(body.marked[0]).toMatchObject({ server: "Home", channel: "general", m: { authorAvatar: "B", seq: 7 } })
  })

  it("serves GET/PUT/DELETE for channel and server notification overrides with auth before body parse", async () => {
    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    const unownedPut = await req.human("PUT", "/api/community/bots/bot-1/notifications/channel/ch-1", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(unownedPut.status).toBe(404)

    mockGetBotOwnedBy.mockResolvedValue({ id: "bot-1" })
    mockGetChannel.mockResolvedValue({ id: "ch-1", type: "text", serverId: "srv-1", parentChannelId: null })
    mockGetChannelForMember.mockResolvedValue({ id: "ch-1", type: "text", serverId: "srv-1", parentChannelId: null })
    mockGetChannelSetting.mockResolvedValueOnce({ level: "mentions" })
    mockSetChannelLevel.mockResolvedValueOnce({ setting: { level: "all" } })
    mockGetMember.mockResolvedValue({ userId: "bot-1", role: "member" })
    mockGetServerSetting.mockResolvedValueOnce({ level: "mute" })
    mockSetServerLevel.mockResolvedValueOnce({ setting: { level: "mentions" } })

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
  })
})
