import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  makeFakeR2Bucket,
  makeHumanSession,
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "./route-test-helpers"

const mockResolveBotActor = vi.fn()
const mockCheckRateLimit = vi.fn()
const mockFanOutToUsers = vi.fn()
const mockTrackLifetime = vi.fn()
const mockDispatchMessage = vi.fn()
const mockHandleHumanSend = vi.fn()
const mockDispatchBotWebhookDelivery = vi.fn()

const mockDbServices = vi.hoisted(() => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))
vi.mock("../services/db", () => mockDbServices)
vi.mock("../services/bot-auth", () => ({
  resolveBotActor: (...args: unknown[]) => mockResolveBotActor(...args),
}))
vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
vi.mock("../services/fanout", () => ({
  fanOutToUsers: (...args: unknown[]) => mockFanOutToUsers(...args),
  trackLifetime: (...args: unknown[]) => mockTrackLifetime(...args),
  fanOutToChannel: vi.fn(),
  fanOutToChannelUsers: vi.fn(),
  fanOutToServer: vi.fn(),
}))
vi.mock("../services/dispatch-message", () => ({
  dispatchMessage: (...args: unknown[]) => mockDispatchMessage(...args),
}))
vi.mock("../services/message-send", () => ({
  handleHumanSend: (...args: unknown[]) => mockHandleHumanSend(...args),
}))
vi.mock("../services/bot-webhook-crypto", () => ({
  dispatchBotWebhookDelivery: (...args: unknown[]) => mockDispatchBotWebhookDelivery(...args),
}))

const mockCommAccess = vi.fn()
const mockSurfaceAccess = vi.fn()
vi.mock("@alook/shared/community-permissions", () => ({
  requireMessageSurfaceAccess: (...args: unknown[]) => mockSurfaceAccess(...args),
  requireMessageSurfaceAccessBatch: async (db: unknown, ids: readonly string[], uid: string) =>
    new Map(await Promise.all(ids.map(async (id) => [id, await mockSurfaceAccess(db, id, uid)] as const))),
  requireMessageSurfaceCommunicationAccess: (...args: unknown[]) => mockCommAccess(...args),
  requireMessageSurfaceCommunicationAccessBatch: async (db: unknown, ids: readonly string[], uid: string) =>
    new Map(await Promise.all(ids.map(async (id) => [id, await mockCommAccess(db, id, uid)] as const))),
}))

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  user: {
    getUsersByIdsInternal: vi.fn(),
  },
  communityMembersResolver: {
    resolveChannelContentRecipientUserIds: vi.fn(),
    resolveChannelsContentRecipientUserIdsBatch: vi.fn(),
  },
  communityBotPrivateInbox: {
    enqueuePrivateInboxEvent: vi.fn(),
    deletePendingPrivateInboxEventsForSource: vi.fn(),
  },
  communityUserProfile: {
    resolveHiddenBotIds: vi.fn(),
    resolveHiddenBotServerIds: vi.fn(),
  },
  communityFriendship: {
    isBlocked: vi.fn(),
  },
  communityBan: {
    findBannedUserIdInServer: vi.fn(),
    findBannedServerIds: vi.fn(),
  },
  communityNotificationEligibility: {
    loadUserNotificationSettingLookup: vi.fn(),
  },
  communityPage: {
    getOwnedPage: vi.fn(),
    getReadablePage: vi.fn(),
    getReadableResource: vi.fn(),
    listReadablePageChannels: vi.fn(),
    deleteOwnedPage: vi.fn(),
    getPageByPublicShareToken: vi.fn(),
    setPagePublicShareToken: vi.fn(),
    getPageState: vi.fn(),
    writePageStateCas: vi.fn(),
    listPageLinkedChannelIds: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../app"

const SECRET = "pages-interactive-test-secret"
const PAGE_HOST_KEY = "page-host-service-key-32-bytes-ok"
const humanCookie = (token = "tok_pg_int") => makeSignedSessionCookie(SECRET, token)
const contractHeaders = (extra: Record<string, string> = {}) => ({
  [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
  ...extra,
})

const basePage = (overrides: Record<string, unknown> = {}) => ({
  id: "pg_int_1",
  artifactId: "art_int_1",
  archiveAttachmentId: "att_int_1",
  ownerUserId: "owner_1",
  botId: "bot_1",
  publicShareToken: null,
  type: "page",
  title: "Release Board",
  createdAt: "2026-12-23T00:00:00.000Z",
  ...overrides,
})

const linkedPage = (overrides: Record<string, unknown> = {}) => ({
  ...basePage(overrides),
  messageId: "msg_1",
  sourceBotId: "bot_1",
  sourceAuthorId: "bot_1",
  sourceAuthorIsBot: true,
  sourceAuthorOwnerUserId: "owner_1",
  sourceMessageEmbeds: null,
  channelId: "chan_1",
  channelType: "text",
  channelServerId: "srv_1",
  ...overrides,
})

describe("interactive Alook Page routes (state, private-inbox send, visibility, delegation, public state)", () => {
  let env: ApiEnv
  let pendingLifetime: Promise<unknown>[]

  beforeEach(() => {
    vi.resetAllMocks()
    pendingLifetime = []
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockFanOutToUsers.mockResolvedValue(undefined)
    mockCommAccess.mockResolvedValue({ ok: true, value: {} })
    mockSurfaceAccess.mockResolvedValue({ ok: true, value: {} })
    q.communityBan.findBannedUserIdInServer.mockResolvedValue(null)
    q.communityBan.findBannedServerIds.mockImplementation(async (db: unknown, sids: readonly string[], ...u: string[]) =>
      new Set((await Promise.all(sids.map(async (s) => ((await q.communityBan.findBannedUserIdInServer(db, s, ...u)) ? s : null)))).filter(Boolean) as string[]),
    )
    mockTrackLifetime.mockImplementation((_deps: unknown, work: Promise<unknown>) => {
      pendingLifetime.push(work)
    })
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "owner_1", email: "owner@example.test" }),
    )
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValue(new Set<string>())
    q.communityUserProfile.resolveHiddenBotServerIds.mockImplementation(async (db: unknown, sids: readonly string[], bot: { id: string }) =>
      new Set((await Promise.all(sids.map(async (s) => ((await q.communityUserProfile.resolveHiddenBotIds(db, { kind: "server", serverId: s, viewerId: "", revealToOwner: true }, [bot])).has(bot.id) ? s : null)))).filter(Boolean) as string[]),
    )
    q.communityFriendship.isBlocked.mockResolvedValue(false)
    q.communityNotificationEligibility.loadUserNotificationSettingLookup.mockResolvedValue({
      byChannelId: new Map(),
      byServerId: new Map(),
    })
    q.communityBotPrivateInbox.deletePendingPrivateInboxEventsForSource.mockResolvedValue(undefined)
    q.communityPage.listPageLinkedChannelIds.mockResolvedValue(["chan_1"])
    q.communityPage.listReadablePageChannels.mockResolvedValue([
      {
        channelId: "chan_1",
        channelType: "text",
        channelServerId: "srv_1",
        messageEmbeds: null,
        authorId: "bot_1",
        authorIsBot: true,
        authorOwnerUserId: "owner_1",
      },
    ])
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValue([
      "owner_1",
      "member_1",
      "bot_1",
      "deleted_1",
    ])
    q.communityMembersResolver.resolveChannelsContentRecipientUserIdsBatch.mockImplementation(
      async (db: unknown, ids: readonly string[]) =>
        [...new Set((await Promise.all(ids.map((id) => q.communityMembersResolver.resolveChannelContentRecipientUserIds(db, id)))).flat())],
    )
    const allUsers = [
      { id: "owner_1", name: "Owner", discriminator: "1001", isBot: false, ownerUserId: null, deletedAt: null },
      { id: "member_1", name: "Member", discriminator: "1002", isBot: false, ownerUserId: null, deletedAt: null },
      { id: "bot_1", name: "Cecilia", discriminator: "7971", isBot: true, ownerUserId: "owner_1", deletedAt: null },
      { id: "foreign_bot", name: "Foreign", discriminator: "2222", isBot: true, ownerUserId: "other_owner", deletedAt: null },
      { id: "deleted_1", name: "Ghost", discriminator: "9999", isBot: false, ownerUserId: null, deletedAt: "2026-12-01T00:00:00Z" },
    ]
    q.user.getUsersByIdsInternal.mockImplementation(async (_db: unknown, ids: string[]) =>
      allUsers.filter((u) => ids.includes(u.id)),
    )
    env = {
      DB: {} as D1Database,
      COMMUNITY_MEDIA: makeFakeR2Bucket().bucket,
      ALOOK_PAGE_HOST: {
        fetch: vi.fn(async () =>
          Response.json({
            directUrl: "https://art-int-1.alook.page/_p/v1/sig/index.html",
            contentOrigin: "https://art-int-1.alook.page",
          }),
        ),
      },
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: "https://alook.ai",
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
      ALOOK_PAGE_SERVICE_KEY: PAGE_HOST_KEY,
    } as unknown as ApiEnv
  })

  it("handles GET/PUT /:id/state (omits dead canSend, browser-only WS without updatedBy, 0 bot wakes, CAS, depth/replace sanitization)", async () => {
    const page = basePage()
    q.communityPage.getReadableResource.mockResolvedValue(page)
    q.communityPage.getPageState.mockResolvedValue(null)

    const getOwner = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)
    expect(getOwner.status).toBe(200)
    const getBody = (await getOwner.json()) as Record<string, unknown>
    expect(getBody).toEqual({
      pageId: "pg_int_1",
      title: "Release Board",
      state: {},
      version: 0,
      updatedAt: null,
      updatedBy: null,
      canWrite: true,
    })
    expect(getBody.canSend).toBeUndefined()
    expect(getBody.archiveAttachmentId).toBeUndefined()

    // Owner PUT -> 200, browser-only WS fanOutToUsers without updatedBy (0 bot wakes)
    q.communityPage.writePageStateCas.mockResolvedValueOnce({
      pageId: "pg_int_1",
      stateJson: JSON.stringify({ checked: ["ci"] }),
      version: 1,
      updatedAt: "2026-12-23T01:00:00.000Z",
      updatedBy: "owner_1",
    })
    const putOwner = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      method: "PUT",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ baseVersion: 0, patch: { checked: ["ci"] } }),
    }, env)
    expect(putOwner.status).toBe(200)
    await Promise.all(pendingLifetime)
    expect(mockDispatchMessage).not.toHaveBeenCalled()
    expect(mockDispatchBotWebhookDelivery).not.toHaveBeenCalled()
    expect(mockFanOutToUsers).toHaveBeenCalledTimes(1)
    expect(q.communityPage.listPageLinkedChannelIds).toHaveBeenCalledWith(
      expect.anything(),
      "pg_int_1",
      "owner_1",
      20,
    )
    const [, recipients, wsEvent] = mockFanOutToUsers.mock.calls[0]!
    expect(recipients).toEqual(["owner_1", "member_1"])
    expect(wsEvent).toEqual({
      type: WS_EVENTS.PAGE_STATE_UPDATED,
      pageId: "pg_int_1",
      version: 1,
      updatedAt: "2026-12-23T01:00:00.000Z",
    })
    expect((wsEvent as Record<string, unknown>).updatedBy).toBeUndefined()

    // Reject { baseVersion, state } without replace: true (400)
    const missingReplace = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      method: "PUT",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ baseVersion: 0, state: { a: 1 } }),
    }, env)
    expect(missingReplace.status).toBe(400)

    // Reject depth > 16 with 400 (not silently dropped)
    let deep: Record<string, unknown> = { leaf: true }
    for (let i = 0; i < 18; i++) deep = { nested: deep }
    const deepRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      method: "PUT",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ baseVersion: 0, patch: deep }),
    }, env)
    expect(deepRes.status).toBe(400)

    // replace: true sanitizes prototype keys recursively
    q.communityPage.writePageStateCas.mockResolvedValueOnce({
      pageId: "pg_int_1",
      stateJson: JSON.stringify({ ok: 1 }),
      version: 1,
      updatedAt: "2026-12-23T01:02:00.000Z",
      updatedBy: "owner_1",
    })
    const replaceRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      method: "PUT",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: '{"baseVersion":0,"replace":true,"state":{"ok":1,"__proto__":{"bad":true},"constructor":{"bad":1}}}',
    }, env)
    expect(replaceRes.status).toBe(200)
    expect(q.communityPage.writePageStateCas).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ stateJson: '{"ok":1}' }),
    )

    // 409 CAS conflict fast-path: stale baseVersion short-circuits before writePageStateCas
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    q.communityPage.getPageState.mockClear()
    q.communityPage.writePageStateCas.mockClear()
    q.communityPage.getPageState.mockResolvedValueOnce({
      pageId: "pg_int_1",
      stateJson: '{"step":2}',
      version: 2,
      updatedAt: "t2",
      updatedBy: "bot_1",
    })
    const fastConflict = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      method: "PUT",
      headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, patch: { step: 9 } }),
    }, env)
    expect(fastConflict.status).toBe(409)
    expect(q.communityPage.writePageStateCas).not.toHaveBeenCalled()
    expect(q.communityPage.getPageState).toHaveBeenCalledTimes(1)
    expect(await fastConflict.json()).toMatchObject({
      code: "STATE_VERSION_CONFLICT",
      current: { state: { step: 2 }, version: 2 },
    })

    // > 64 KiB serialized state -> 400
    q.communityPage.getPageState.mockResolvedValueOnce({ pageId: "pg_int_1", stateJson: "{}", version: 2, updatedAt: "t2", updatedBy: "bot_1" })
    const oversize = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      method: "PUT",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ baseVersion: 2, patch: { big: "a".repeat(66_000) } }),
    }, env)
    expect(oversize.status).toBe(400)
  })

  it("enforces P0-1 Hide My Bots & neutral non-oracle copy across /viewer-token and POST /:id/send (server & Group DM)", async () => {
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "member_1", email: "member@example.test" }),
    )
    // Cross-server hide_my_bots=1: resolveHiddenBotIds hides bot_1
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage({ channelType: "text", channelServerId: "srv_1" }))
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValue(new Set(["bot_1"]))

    const hiddenViewer = await app.request("https://alook.ai/api/community/pages/pg_int_1/viewer-token", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ sourceMessageId: "msg_1" }),
    }, env)
    expect(hiddenViewer.status).toBe(200)
    await expect(hiddenViewer.json()).resolves.toMatchObject({
      canWrite: true,
      canSend: false,
      botName: null,
    })

    const hiddenSend = await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "Probe hidden bot" }),
    }, env)
    expect(hiddenSend.status).toBe(403)
    const hiddenBody = (await hiddenSend.json()) as { error: { code: string; message: string } }
    expect(hiddenBody.error.message).toBe("Notifications are unavailable on this page")
    expect(JSON.stringify(hiddenBody).toLowerCase()).not.toContain("bot")

    // Group DM non-friend: scope is group_dm and resolveHiddenBotIds hides bot_1
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage({ channelType: "group_dm", channelServerId: null }))
    const gdmViewer = await app.request("https://alook.ai/api/community/pages/pg_int_1/viewer-token", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ sourceMessageId: "msg_1" }),
    }, env)
    expect(gdmViewer.status).toBe(200)
    await expect(gdmViewer.json()).resolves.toMatchObject({ canWrite: true, canSend: false, botName: null })
    expect(q.communityUserProfile.resolveHiddenBotIds).toHaveBeenLastCalledWith(
      expect.anything(),
      { kind: "group_dm", viewerId: "member_1" },
      expect.any(Array),
    )

    // Botless Page returns identical 403 neutral error (zero bot-existence oracle)
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage({ botId: null }))
    const botlessSend = await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "Probe missing bot" }),
    }, env)
    expect(botlessSend.status).toBe(403)
    expect(await botlessSend.json()).toEqual(hiddenBody)
  })

  it("enforces P0-2 forwarded Page, read-only admins channel, foreign bot, and blocked user denials (403 + canWrite/canSend false)", async () => {
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "member_1", email: "member@example.test" }),
    )

    // (a) Forwarded Page reader -> canWrite: false, PUT/POST -> 403
    q.communityPage.getReadablePage.mockResolvedValue(
      linkedPage({
        sourceMessageEmbeds: JSON.stringify([{
          kind: "forwarded_message",
          sourceKind: "channel",
          sourceLabel: "#general",
          sourceRef: "/srv#0001/general#1",
          items: [{ authorId: "bot_1", authorName: "Cecilia", content: "Release Board", createdAt: "2026-12-23T00:00:00.000Z" }],
        }]),
      }),
    )
    const fwdViewer = await app.request("https://alook.ai/api/community/pages/pg_int_1/viewer-token", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ sourceMessageId: "msg_1" }),
    }, env)
    await expect(fwdViewer.json()).resolves.toMatchObject({ canWrite: false, canSend: false, botName: null })
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/state?sourceMessageId=msg_1", {
      method: "PUT",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ baseVersion: 0, patch: { hack: 1 } }),
    }, env)).status).toBe(403)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "From forward" }),
    }, env)).status).toBe(403)

    // (b) Read-only member of postingPolicy='admins' channel -> canWrite: false, PUT/POST -> 403
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage())
    mockCommAccess.mockResolvedValue({ ok: false, status: 403, error: "admins only" })
    const roViewer = await app.request("https://alook.ai/api/community/pages/pg_int_1/viewer-token", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ sourceMessageId: "msg_1" }),
    }, env)
    await expect(roViewer.json()).resolves.toMatchObject({ canWrite: false, canSend: false, botName: null })
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/state?sourceMessageId=msg_1", {
      method: "PUT",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ baseVersion: 0, patch: { hack: 1 } }),
    }, env)).status).toBe(403)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "From read-only channel" }),
    }, env)).status).toBe(403)

    // (c) Foreign bot (bot.ownerUserId !== page.ownerUserId) -> 403
    mockCommAccess.mockResolvedValue({ ok: true, value: {} })
    mockSurfaceAccess.mockResolvedValue({ ok: true, value: {} })
    q.communityBan.findBannedUserIdInServer.mockResolvedValue(null)
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage({ botId: "foreign_bot" }))
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "Trigger foreign bot" }),
    }, env)).status).toBe(403)

    // (d) Blocked user -> 403
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage({ botId: "bot_1" }))
    q.communityFriendship.isBlocked.mockResolvedValueOnce(true)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "From blocked user" }),
    }, env)).status).toBe(403)
  })

  it("delivers authorized POST /:id/send via private inbox, cleans pending inbox rows on Page delete, and serves public read-only state", async () => {
    q.communityPage.getReadableResource.mockResolvedValue(basePage())
    q.communityPage.getPageState.mockResolvedValue({
      pageId: "pg_int_1",
      stateJson: '{"step":3}',
      version: 3,
      updatedAt: "2026-12-23T01:00:00.000Z",
      updatedBy: "owner_1",
    })
    q.communityBotPrivateInbox.enqueuePrivateInboxEvent.mockImplementation(async (_db: unknown, input: Record<string, unknown>) => ({
      inserted: true,
      event: { id: "bpi_page_1", ...input },
    }))
    mockDispatchBotWebhookDelivery.mockResolvedValueOnce({
      outcome: "dispatched",
      delivery: { id: "bpi_page_1" },
    })

    const okOwner = await app.request("https://alook.ai/api/community/pages/pg_int_1/send", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "Ship release v1" }),
    }, env)
    expect(okOwner.status).toBe(200)
    await expect(okOwner.json()).resolves.toEqual({ delivered: true, status: "dispatched", eventId: "bpi_page_1" })
    expect(mockHandleHumanSend).not.toHaveBeenCalled()

    // Rate limit community:pageSend -> 429 with Retry-After
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })
    const limited = await app.request("https://alook.ai/api/community/pages/pg_int_1/send", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "Burst" }),
    }, env)
    expect(limited.status).toBe(429)
    expect(limited.headers.get("Retry-After")).toBe("42")

    // DELETE /:id cleans up pending private inbox rows for sourceKind='page'
    q.communityPage.getOwnedPage.mockResolvedValueOnce(basePage())
    q.communityPage.deleteOwnedPage.mockResolvedValueOnce({ id: "pg_int_1" })
    const delRes = await app.request("https://alook.ai/api/community/pages/pg_int_1", {
      method: "DELETE",
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)
    expect(delRes.status).toBe(200)
    expect(q.communityBotPrivateInbox.deletePendingPrivateInboxEventsForSource).toHaveBeenCalledWith(
      expect.anything(),
      "page",
      "pg_int_1",
    )

    // Public state returns ONLY { state, version, updatedAt }
    const token = "P".repeat(43)
    q.communityPage.getPageByPublicShareToken.mockResolvedValueOnce(basePage({ publicShareToken: token }))
    q.communityPage.getPageState.mockResolvedValueOnce({
      pageId: "pg_int_1",
      stateJson: JSON.stringify({ items: [{ id: 1, done: true }] }),
      version: 4,
      updatedAt: "2026-12-23T02:00:00.000Z",
      updatedBy: "owner_1",
    })
    const pubRes = await app.request(`https://alook.ai/api/public/pages/${token}/state`, {}, env)
    expect(pubRes.status).toBe(200)
    const pubBody = (await pubRes.json()) as Record<string, unknown>
    expect(Object.keys(pubBody).sort()).toEqual(["state", "updatedAt", "version"])
    expect(pubBody.updatedBy).toBeUndefined()
  })

  it("rejects docs/slides on interactive /state, /send, public /state, and viewer-token, and enforces bot surface/ban isolation", async () => {
    for (const nonPageType of ["docs", "slides"] as const) {
      q.communityPage.getReadableResource.mockResolvedValue(basePage({ type: nonPageType }))
      q.communityPage.getReadablePage.mockResolvedValue(linkedPage({ type: nonPageType }))
      q.communityPage.getPageByPublicShareToken.mockResolvedValue(basePage({ type: nonPageType, publicShareToken: "Q".repeat(43) }))

      expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
        headers: contractHeaders({ Cookie: humanCookie() }),
      }, env)).status).toBe(404)
      expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
        method: "PUT",
        headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
        body: JSON.stringify({ baseVersion: 0, patch: { a: 1 } }),
      }, env)).status).toBe(404)
      expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/send", {
        method: "POST",
        headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
        body: JSON.stringify({ text: "wake bot" }),
      }, env)).status).toBe(404)
      expect((await app.request(`https://alook.ai/api/public/pages/${"Q".repeat(43)}/state`, {}, env)).status).toBe(404)

      const vt = await app.request("https://alook.ai/api/community/pages/pg_int_1/viewer-token", {
        method: "POST",
        headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
        body: JSON.stringify({ sourceMessageId: "msg_1" }),
      }, env)
      expect(vt.status).toBe(200)
      await expect(vt.json()).resolves.toMatchObject({ canWrite: false, canSend: false, botName: null })
    }

    // External member hitting Page whose creator bot lacks surface access (non-member/kicked/perm_none/private-excluded) or is banned
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "member_1", email: "member@example.test" }),
    )
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage())
    mockCommAccess.mockImplementation(async (_db: unknown, _id: string, uid: string) =>
      uid === "bot_1" ? { ok: false, status: 403, error: "forbidden" } : { ok: true, value: {} },
    )
    const deniedVt = await app.request("https://alook.ai/api/community/pages/pg_int_1/viewer-token", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ sourceMessageId: "msg_1" }),
    }, env)
    expect(deniedVt.status).toBe(200)
    await expect(deniedVt.json()).resolves.toMatchObject({ canWrite: true, canSend: false, botName: null })
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "wake private bot" }),
    }, env)).status).toBe(403)

    // Banned creator bot also denied even if surface access mock returned ok
    mockCommAccess.mockResolvedValue({ ok: true, value: {} })
    q.communityBan.findBannedUserIdInServer.mockResolvedValueOnce("bot_1").mockResolvedValueOnce("bot_1")
    const bannedVt = await app.request("https://alook.ai/api/community/pages/pg_int_1/viewer-token", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ sourceMessageId: "msg_1" }),
    }, env)
    await expect(bannedVt.json()).resolves.toMatchObject({ canWrite: true, canSend: false, botName: null })
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "wake banned bot" }),
    }, env)).status).toBe(403)

    // Authorized member send persists sourceRefId=msg_1 for offline dispatch re-verification
    q.communityPage.getPageState.mockResolvedValueOnce(null)
    q.communityBotPrivateInbox.enqueuePrivateInboxEvent.mockImplementationOnce(async (_db: unknown, input: Record<string, unknown>) => ({
      inserted: true,
      event: { id: "bpi_member_1", ...input },
    }))
    mockDispatchBotWebhookDelivery.mockResolvedValueOnce({ outcome: "dispatched", delivery: { id: "bpi_member_1" } })
    const okMember = await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "approved" }),
    }, env)
    expect(okMember.status).toBe(200)
    expect(q.communityBotPrivateInbox.enqueuePrivateInboxEvent).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ sourceKind: "page", sourceId: "pg_int_1", sourceRefId: "msg_1", senderId: "member_1" }),
    )
  })

  it("rejects dashboard pages with 404 on interactive /state, /send, and public /state + /viewer-token", async () => {
    const token = "D".repeat(43)
    const dash = basePage({ id: "pg_dash_1", type: "dashboard", title: "KPI Pulse", publicShareToken: token })
    q.communityPage.getReadableResource.mockResolvedValue(dash)
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage({ id: "pg_dash_1", type: "dashboard", title: "KPI Pulse" }))
    q.communityPage.getPageByPublicShareToken.mockResolvedValue(dash)
    const hdrs = contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" })
    expect((await app.request("https://alook.ai/api/community/pages/pg_dash_1/state", { headers: hdrs }, env)).status).toBe(404)
    expect((await app.request("https://alook.ai/api/community/pages/pg_dash_1/state", {
      method: "PUT", headers: hdrs, body: JSON.stringify({ baseVersion: 0, patch: { a: 1 } }),
    }, env)).status).toBe(404)
    expect((await app.request("https://alook.ai/api/community/pages/pg_dash_1/send", {
      method: "POST", headers: hdrs, body: JSON.stringify({ text: "refresh" }),
    }, env)).status).toBe(404)
    expect((await app.request(`https://alook.ai/api/public/pages/${token}/state`, {}, env)).status).toBe(404)
    expect((await app.request(`https://alook.ai/api/public/pages/${token}/viewer-token`, { method: "POST" }, env)).status).toBe(404)
  })

  it("uses primary DB on GET /:id/state, returns title, and scopes archiveAttachmentId to household bots", async () => {
    const page = basePage({ title: "Ops Tracker", archiveAttachmentId: "att_archive_9" })
    q.communityPage.getReadableResource.mockResolvedValue(page)
    q.communityPage.getPageState.mockResolvedValue({
      pageId: "pg_int_1",
      stateJson: '{"ok":true}',
      version: 3,
      updatedAt: "2026-12-28T00:00:00.000Z",
      updatedBy: "bot_1",
    })

    // Household bot -> primary DB only, includes title + archiveAttachmentId
    mockDbServices.getDb.mockClear()
    mockDbServices.getPrimaryDb.mockClear()
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const botRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(botRes.status).toBe(200)
    expect(mockDbServices.getPrimaryDb).toHaveBeenCalled()
    expect(mockDbServices.getDb).not.toHaveBeenCalled()
    expect(q.communityPage.getReadableResource).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "primary-db" }),
      "pg_int_1",
      "bot_1",
    )
    expect(await botRes.json()).toEqual({
      pageId: "pg_int_1",
      title: "Ops Tracker",
      state: { ok: true },
      version: 3,
      updatedAt: "2026-12-28T00:00:00.000Z",
      updatedBy: "bot_1",
      canWrite: true,
      archiveAttachmentId: "att_archive_9",
    })

    // External (non-household) bot -> title included, archiveAttachmentId omitted
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "foreign_bot", ownerUserId: "other_owner", machineId: "m2", isActive: true },
    })
    const extBotRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      headers: { Authorization: "Bearer crk_ext_tok" },
    }, env)
    expect(extBotRes.status).toBe(200)
    const extBotBody = (await extBotRes.json()) as Record<string, unknown>
    expect(extBotBody.title).toBe("Ops Tracker")
    expect(extBotBody.archiveAttachmentId).toBeUndefined()

    // Human owner -> title included, archiveAttachmentId omitted
    const humanRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)
    expect(humanRes.status).toBe(200)
    const humanBody = (await humanRes.json()) as Record<string, unknown>
    expect(humanBody.title).toBe("Ops Tracker")
    expect(humanBody.archiveAttachmentId).toBeUndefined()
  })
})
