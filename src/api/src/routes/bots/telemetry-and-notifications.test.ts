import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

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

function makeCookie(token = "tok_tel"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community bots audit-log, marks, and notification override routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess-1",
      userId: "owner-1",
      email: "owner@example.com",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
  })

  it("serves GET /:id/audit-log with 404 for unowned bot and composite nextCursor", async () => {
    mockListOwnedBotActivityEvents.mockResolvedValueOnce(null)
    const missing = await app.request(
      "https://alook.ai/api/community/bots/bot-1/audit-log",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(missing.status).toBe(404)

    mockListOwnedBotActivityEvents.mockResolvedValueOnce([
      {
        id: "ev-2",
        kind: "text",
        payload: JSON.stringify({ text: "hello" }),
        sessionId: "s1",
        launchId: "l1",
        createdAt: "2026-12-01T00:00:02.000Z",
      },
      {
        id: "ev-1",
        kind: "unknown_future_kind",
        payload: "not-json",
        sessionId: "s1",
        launchId: "l1",
        createdAt: "2026-12-01T00:00:01.000Z",
      },
    ])
    const page = await app.request(
      "https://alook.ai/api/community/bots/bot-1/audit-log?limit=2",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(page.status).toBe(200)
    const body = (await page.json()) as {
      events: Array<{ id: string; payload: unknown }>
      nextCursor: { beforeCreatedAt: string; beforeId: string } | null
    }
    expect(body.events).toHaveLength(2)
    expect(body.events[1]?.payload).toBeNull()
    expect(body.nextCursor).toEqual({
      beforeCreatedAt: "2026-12-01T00:00:01.000Z",
      beforeId: "ev-1",
    })
  })

  it("serves GET /:id/marks hydrated with channel, server, and author avatar fallback", async () => {
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot-1" })
    mockListAccessVisibleAnchorScopeForUser.mockResolvedValueOnce({
      anchorChannelIds: ["ch-1"],
    })
    mockListMarksForUser.mockResolvedValueOnce([
      {
        mark: {
          id: "mk-1",
          channelId: "ch-1",
          note: "Check later",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
        message: {
          id: "msg-1",
          content: "Pinned note",
          seq: 7,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
        author: {
          id: "u-2",
          name: "bob",
          image: null,
          avatarVersion: 0,
        },
      },
    ])
    mockGetChannelsByIds.mockResolvedValueOnce([
      { id: "ch-1", name: "general", serverId: "srv-1", parentChannelId: null },
    ])
    mockGetServersByIds.mockResolvedValueOnce([{ id: "srv-1", name: "Home" }])

    const res = await app.request(
      "https://alook.ai/api/community/bots/bot-1/marks",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      marked: Array<{ server: string; channel: string; m: { authorAvatar: string; seq: number } }>
    }
    expect(body.marked[0]).toMatchObject({
      server: "Home",
      channel: "general",
      m: { authorAvatar: "B", seq: 7 },
    })
  })

  it("serves GET/PUT/DELETE for channel and server notification overrides with auth before body parse", async () => {
    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    const unownedPut = await app.request(
      "https://alook.ai/api/community/bots/bot-1/notifications/channel/ch-1",
      {
        method: "PUT",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: "{bad",
      },
      makeEnv(),
    )
    expect(unownedPut.status).toBe(404)

    mockGetBotOwnedBy.mockResolvedValue({ id: "bot-1" })
    mockGetChannel.mockResolvedValue({ id: "ch-1", type: "text", serverId: "srv-1", parentChannelId: null })
    mockGetChannelForMember.mockResolvedValue({ id: "ch-1", type: "text", serverId: "srv-1", parentChannelId: null })
    mockGetChannelSetting.mockResolvedValueOnce({ level: "mentions" })
    mockSetChannelLevel.mockResolvedValueOnce({ setting: { level: "all" } })
    mockGetMember.mockResolvedValue({ userId: "bot-1", role: "member" })
    mockGetServerSetting.mockResolvedValueOnce({ level: "mute" })
    mockSetServerLevel.mockResolvedValueOnce({ setting: { level: "mentions" } })

    const chGet = await app.request(
      "https://alook.ai/api/community/bots/bot-1/notifications/channel/ch-1",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(chGet.status).toBe(200)
    await expect(chGet.json()).resolves.toEqual({ level: "mentions", serverId: "srv-1" })

    const chPut = await app.request(
      "https://alook.ai/api/community/bots/bot-1/notifications/channel/ch-1",
      {
        method: "PUT",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ level: "all" }),
      },
      makeEnv(),
    )
    expect(chPut.status).toBe(200)

    const chDel = await app.request(
      "https://alook.ai/api/community/bots/bot-1/notifications/channel/ch-1",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(chDel.status).toBe(204)

    const srvGet = await app.request(
      "https://alook.ai/api/community/bots/bot-1/notifications/server/srv-1",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(srvGet.status).toBe(200)
    await expect(srvGet.json()).resolves.toEqual({ level: "mute" })

    const srvPut = await app.request(
      "https://alook.ai/api/community/bots/bot-1/notifications/server/srv-1",
      {
        method: "PUT",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ level: "mentions" }),
      },
      makeEnv(),
    )
    expect(srvPut.status).toBe(200)

    const srvDel = await app.request(
      "https://alook.ai/api/community/bots/bot-1/notifications/server/srv-1",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(srvDel.status).toBe(204)
  })
})
