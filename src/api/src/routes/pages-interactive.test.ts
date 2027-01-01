import { createHmac, timingSafeEqual } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  makeFakeR2Bucket,
  makeHumanSession,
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
  getDb: vi.fn(() => ({ kind: "read-db", select: vi.fn() })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db", select: vi.fn() })),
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
  automation: {
    authenticateSdkAccessCode: vi.fn(),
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
    isExplicitPageWriter: vi.fn(),
    deleteOwnedPage: vi.fn(),
    getPageByPublicShareToken: vi.fn(),
    setPagePublicShareToken: vi.fn(),
    isPageBoundToReadOnlyServerForBot: vi.fn(),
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
  artifactId: "art_int1234567",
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

function createLiveKvPageHostStub(options: { live?: boolean } = {}) {
  const store = new Map<string, unknown>()
  let live = options.live ?? true
  let doHits = 0
  let nextOverride: (() => Response) | null = null

  const fetch = vi.fn(async (req: Request) => {
    if (nextOverride) {
      const fn = nextOverride
      nextOverride = null
      return fn()
    }
    const url = new URL(req.url)
    if (url.pathname.startsWith("/alook/direct-open/")) {
      return Response.json({
        directUrl: "https://art-int1234567.alook.page/_p/v1/sig/index.html",
        contentOrigin: "https://art-int1234567.alook.page",
      })
    }
    if (url.pathname.startsWith("/alook/resources/") && req.method === "DELETE") {
      return Response.json({ deleted: true })
    }
    if (url.pathname !== "/_alook/live/kv") return Response.json({ error: "Not found" }, { status: 404 })
    if (req.headers.get("origin") !== url.origin) {
      return Response.json({ error: "Forbidden", code: "FORBIDDEN_ORIGIN" }, { status: 403 })
    }
    const label = url.hostname.split(".")[0] ?? ""
    const expectedArtifactId = label.startsWith("art-") ? `art_${label.slice(4)}` : ""
    const auth = req.headers.get("authorization") ?? ""
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : ""
    const [encoded, sig] = token.split(".")
    if (!encoded || !sig) {
      return Response.json({ error: "Invalid live ticket", code: "INVALID_TICKET" }, { status: 401 })
    }
    const expectedSig = createHmac("sha256", PAGE_HOST_KEY).update(`live:${encoded}`).digest()
    const givenSig = Buffer.from(sig, "base64url")
    if (givenSig.length !== expectedSig.length || !timingSafeEqual(givenSig, expectedSig)) {
      return Response.json({ error: "Invalid live ticket", code: "INVALID_TICKET" }, { status: 401 })
    }
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
      a: string
      s: string
      e: number
    }
    if (payload.a !== expectedArtifactId || payload.s !== "member" || payload.e <= Date.now()) {
      return Response.json({ error: "Invalid live ticket", code: "INVALID_TICKET" }, { status: 401 })
    }
    if (!live) {
      return Response.json({ error: "Live disabled", code: "NOT_LIVE" }, { status: 403 })
    }
    doHits += 1
    if (req.method === "GET") {
      const key = url.searchParams.get("k")
      if (key === null) return Response.json({ entries: Object.fromEntries(store.entries()) })
      return Response.json({ key, value: store.has(key) ? store.get(key) : null })
    }
    const body = (await req.json()) as { op: string; key: string; value?: unknown; delta?: number }
    if (body.op === "del") {
      const deleted = store.delete(body.key)
      return Response.json({ key: body.key, deleted })
    }
    if (body.op === "inc") {
      const cur = store.has(body.key) ? store.get(body.key) : 0
      if (typeof cur !== "number") {
        return Response.json({ error: "KV not numeric", code: "NOT_NUMERIC" }, { status: 400 })
      }
      const next = cur + (body.delta ?? 1)
      store.set(body.key, next)
      return Response.json({ key: body.key, value: next })
    }
    store.set(body.key, body.value ?? null)
    return Response.json({ key: body.key, value: body.value ?? null })
  })

  return {
    fetch,
    setLive: (next: boolean) => { live = next },
    getDoHits: () => doHits,
    overrideOnce: (fn: () => Response) => { nextOverride = fn },
  }
}

describe("interactive Alook Page routes (live KV proxy, private-inbox send, visibility, delegation)", () => {
  let env: ApiEnv
  let kvHost: ReturnType<typeof createLiveKvPageHostStub>

  beforeEach(() => {
    vi.resetAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockFanOutToUsers.mockResolvedValue(undefined)
    mockCommAccess.mockResolvedValue({ ok: true, value: {} })
    mockSurfaceAccess.mockResolvedValue({ ok: true, value: {} })
    q.communityPage.isPageBoundToReadOnlyServerForBot.mockResolvedValue(false)
    q.communityPage.isExplicitPageWriter.mockResolvedValue(false)
    q.communityBan.findBannedUserIdInServer.mockResolvedValue(null)
    q.communityBan.findBannedServerIds.mockImplementation(async (db: unknown, sids: readonly string[], ...u: string[]) =>
      new Set((await Promise.all(sids.map(async (s) => ((await q.communityBan.findBannedUserIdInServer(db, s, ...u)) ? s : null)))).filter(Boolean) as string[]),
    )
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
    kvHost = createLiveKvPageHostStub({ live: true })
    env = {
      DB: {} as D1Database,
      COMMUNITY_MEDIA: makeFakeR2Bucket().bucket,
      WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ allowed: true })) } as unknown as Fetcher,
      ALOOK_PAGE_HOST: { fetch: kvHost.fetch },
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: "https://alook.ai",
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
      ALOOK_PAGE_SERVICE_KEY: PAGE_HOST_KEY,
    } as unknown as ApiEnv
  })

  it("proxies GET/POST /:id/kv with live tickets, auth matrix, aac_* SDK, live:false 403, and meta PII", async () => {
    const page = basePage({ title: "Ops Tracker", archiveAttachmentId: "att_archive_9" })
    q.communityPage.getReadableResource.mockResolvedValue(page)

    // Owner set -> inc -> get key -> get all -> del -> get all (real-time consistency)
    const setRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "set", key: "score", value: 10 }),
    }, env)
    expect(setRes.status).toBe(200)
    await expect(setRes.json()).resolves.toEqual({ key: "score", value: 10 })

    const incRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "inc", key: "score", delta: 5 }),
    }, env)
    expect(incRes.status).toBe(200)
    await expect(incRes.json()).resolves.toEqual({ key: "score", value: 15 })

    const getKeyRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv?key=score", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)
    expect(getKeyRes.status).toBe(200)
    await expect(getKeyRes.json()).resolves.toEqual({ key: "score", value: 15 })

    const getAllRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)
    expect(getAllRes.status).toBe(200)
    await expect(getAllRes.json()).resolves.toEqual({ entries: { score: 15 } })

    // Household bot can write & read, and gets title + archiveAttachmentId ONLY with ?meta=1
    mockResolveBotActor.mockResolvedValue({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const botWrite = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "application/json" },
      body: JSON.stringify({ op: "set", key: "status", value: "ready" }),
    }, env)
    expect(botWrite.status).toBe(200)
    await expect(botWrite.json()).resolves.toEqual({ key: "status", value: "ready" })

    const botMeta = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv?meta=1", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(botMeta.status).toBe(200)
    await expect(botMeta.json()).resolves.toEqual({
      entries: { score: 15, status: "ready" },
      title: "Ops Tracker",
      archiveAttachmentId: "att_archive_9",
    })

    // Read-only server-bound household bot is blocked with 403 on POST /kv
    q.communityPage.isPageBoundToReadOnlyServerForBot.mockResolvedValueOnce(true)
    const roBotWrite = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "application/json" },
      body: JSON.stringify({ op: "del", key: "status" }),
    }, env)
    expect(roBotWrite.status).toBe(403)

    // External (non-household) bot gets 403 on POST /kv and no archiveAttachmentId on GET /kv?meta=1
    mockResolveBotActor.mockResolvedValue({
      kind: "bot",
      actor: { botUserId: "foreign_bot", ownerUserId: "other_owner", machineId: "m2", isActive: true },
    })
    const extBotMeta = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv?meta=1", {
      headers: { Authorization: "Bearer crk_ext_tok" },
    }, env)
    expect(extBotMeta.status).toBe(200)
    const extBody = (await extBotMeta.json()) as Record<string, unknown>
    expect(extBody.archiveAttachmentId).toBeUndefined()
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: { Authorization: "Bearer crk_ext_tok", "Content-Type": "application/json" },
      body: JSON.stringify({ op: "set", key: "pwn", value: 1 }),
    }, env)).status).toBe(403)

    // Readable non-owner human can GET /kv (no archiveAttachmentId) but gets 403 on POST /kv
    q.session.getSessionWithUserByToken.mockResolvedValueOnce(
      makeHumanSession({ userId: "member_1", email: "member@example.test" }),
    )
    const memberGet = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv?meta=1", {
      headers: contractHeaders({ Cookie: humanCookie("tok_member") }),
    }, env)
    expect(memberGet.status).toBe(200)
    expect(((await memberGet.json()) as Record<string, unknown>).archiveAttachmentId).toBeUndefined()

    q.session.getSessionWithUserByToken.mockResolvedValueOnce(
      makeHumanSession({ userId: "member_1", email: "member@example.test" }),
    )
    const memberPost = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "set", key: "hack", value: 1 }),
    }, env)
    expect(memberPost.status).toBe(403)

    // Explicit writer grant allows POST /kv for exact granted user
    q.session.getSessionWithUserByToken.mockResolvedValueOnce(
      makeHumanSession({ userId: "member_1", email: "member@example.test" }),
    )
    q.communityPage.isExplicitPageWriter.mockResolvedValueOnce(true)
    const grantedMemberPost = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "set", key: "collab", value: 2 }),
    }, env)
    expect(grantedMemberPost.status).toBe(200)

    // Owner del removes key
    const delRes = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "del", key: "score" }),
    }, env)
    expect(delRes.status).toBe(200)
    await expect(delRes.json()).resolves.toEqual({ key: "score", deleted: true })

    // Owner aac_* SDK bearer auth: read-only allows GET & blocks POST (403); rw owner allows both; rw outsider 403
    const sdkToken = `aac_${"a".repeat(64)}`
    q.automation.authenticateSdkAccessCode.mockResolvedValueOnce({
      codeId: "c_ro", userId: "owner_1", email: "owner@example.test", name: "Owner", discriminator: "1001",
      expiresAt: null, canRead: true, canWrite: false,
    })
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: contractHeaders({ Authorization: `Bearer ${sdkToken}` }),
    }, env)).status).toBe(200)
    q.automation.authenticateSdkAccessCode.mockResolvedValueOnce({
      codeId: "c_ro", userId: "owner_1", email: "owner@example.test", name: "Owner", discriminator: "1001",
      expiresAt: null, canRead: true, canWrite: false,
    })
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Authorization: `Bearer ${sdkToken}`, "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "set", key: "sdk", value: 1 }),
    }, env)).status).toBe(403)
    q.automation.authenticateSdkAccessCode.mockResolvedValueOnce({
      codeId: "c_rw", userId: "owner_1", email: "owner@example.test", name: "Owner", discriminator: "1001",
      expiresAt: null, canRead: true, canWrite: true,
    })
    const sdkWrite = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Authorization: `Bearer ${sdkToken}`, "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "set", key: "sdk", value: 2 }),
    }, env)
    expect(sdkWrite.status).toBe(200)
    await expect(sdkWrite.json()).resolves.toEqual({ key: "sdk", value: 2 })
    q.automation.authenticateSdkAccessCode.mockResolvedValueOnce({
      codeId: "c_ext", userId: "member_1", email: "member@example.test", name: "Member", discriminator: "1002",
      expiresAt: null, canRead: true, canWrite: true,
    })
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Authorization: `Bearer ${sdkToken}`, "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "set", key: "sdk", value: 3 }),
    }, env)).status).toBe(403)

    // live: false -> 403 NOT_LIVE touching 0 DOs; household bot ?meta=1 still gets title + archiveAttachmentId
    const doHitsBefore = kvHost.getDoHits()
    kvHost.setLive(false)
    const notLiveOwner = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)
    expect(notLiveOwner.status).toBe(403)
    await expect(notLiveOwner.json()).resolves.toMatchObject({ error: { message: "Live disabled" } })

    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const notLiveBot = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(notLiveBot.status).toBe(403)
    await expect(notLiveBot.json()).resolves.toEqual({ error: "Live disabled", code: "NOT_LIVE" })

    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const notLiveBotMeta = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv?meta=1", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(notLiveBotMeta.status).toBe(403)
    await expect(notLiveBotMeta.json()).resolves.toEqual({
      error: "Live disabled",
      code: "NOT_LIVE",
      title: "Ops Tracker",
      archiveAttachmentId: "att_archive_9",
    })
    expect(kvHost.getDoHits()).toBe(doHitsBefore)
  })

  it("handles KV validation, replica fallback, rate-limit/upstream errors, and retired /state 404s", async () => {
    const page = basePage()
    // Replica hit stays purely on readDb without calling getPrimaryDb in the route handler
    mockDbServices.getPrimaryDb.mockClear()
    q.communityPage.getReadableResource.mockClear()
    q.communityPage.getReadableResource.mockResolvedValueOnce(page)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)).status).toBe(200)
    const primaryCallsOnHit = mockDbServices.getPrimaryDb.mock.calls.length
    expect((q.communityPage.getReadableResource.mock.calls[0]?.[0] as { kind?: string })?.kind).toBe("read-db")

    // Replica miss falls back to primary DB on GET /kv (+1 getPrimaryDb call vs replica hit)
    mockDbServices.getPrimaryDb.mockClear()
    q.communityPage.getReadableResource.mockClear()
    q.communityPage.getReadableResource.mockResolvedValueOnce(null).mockResolvedValueOnce(page)
    const fallbackGet = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)
    expect(fallbackGet.status).toBe(200)
    expect(mockDbServices.getPrimaryDb.mock.calls.length).toBe(primaryCallsOnHit + 1)
    expect(q.communityPage.getReadableResource).toHaveBeenCalledTimes(2)

    // Same read/primary DB instance skips redundant fallback query
    const sameDb = { kind: "single-db", select: vi.fn() }
    mockDbServices.getDb.mockReturnValue(sameDb)
    mockDbServices.getPrimaryDb.mockReturnValue(sameDb)
    q.communityPage.getReadableResource.mockClear()
    q.communityPage.getReadableResource.mockResolvedValueOnce(null)
    try {
      expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
        headers: contractHeaders({ Cookie: humanCookie() }),
      }, env)).status).toBe(404)
      expect(q.communityPage.getReadableResource).toHaveBeenCalledTimes(1)
    } finally {
      mockDbServices.getDb.mockImplementation(() => ({ kind: "read-db", select: vi.fn() }))
      mockDbServices.getPrimaryDb.mockImplementation(() => ({ kind: "primary-db", select: vi.fn() }))
    }

    // Unreadable outsider -> 404 on both GET and POST /kv
    q.communityPage.getReadableResource.mockResolvedValue(null)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)).status).toBe(404)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "set", key: "a", value: 1 }),
    }, env)).status).toBe(404)

    // Invalid query & body -> 400
    q.communityPage.getReadableResource.mockResolvedValue(page)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv?key=__proto__", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)).status).toBe(400)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "bogus", key: "a" }),
    }, env)).status).toBe(400)

    // Local rate limit -> 429 with Retry-After
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 17 })
    const rl = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "set", key: "a", value: 1 }),
    }, env)
    expect(rl.status).toBe(429)
    expect(rl.headers.get("Retry-After")).toBe("17")

    // Upstream 429 forwards Retry-After; ?meta=1 omits archiveAttachmentId on 429/503; upstream 401 -> 503
    kvHost.overrideOnce(() =>
      Response.json(
        { error: "Quota", code: "QUOTA_EXCEEDED" },
        { status: 429, headers: { "retry-after": "60" } },
      ),
    )
    const quota = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ op: "set", key: "a", value: 1 }),
    }, env)
    expect(quota.status).toBe(429)
    expect(quota.headers.get("Retry-After")).toBe("60")

    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    kvHost.overrideOnce(() =>
      Response.json({ error: "Quota", code: "QUOTA_EXCEEDED" }, { status: 429 }),
    )
    const meta429 = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv?meta=1", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(meta429.status).toBe(429)
    expect(((await meta429.json()) as Record<string, unknown>).archiveAttachmentId).toBeUndefined()

    kvHost.overrideOnce(() =>
      Response.json({ error: "Invalid live ticket", code: "INVALID_TICKET" }, { status: 401 }),
    )
    const mapped401 = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)
    expect(mapped401.status).toBe(503)
    await expect(mapped401.json()).resolves.toMatchObject({ error: { message: "Page host unavailable" } })

    kvHost.overrideOnce(() => new Response("bad gateway", { status: 502 }))
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)).status).toBe(502)

    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, { ...env, ALOOK_PAGE_HOST: undefined })).status).toBe(503)

    // 1-release rolling-upgrade compat: GET /:id/state returns static metadata for household bots ONLY (0 DO calls)
    const doHitsBeforeState = kvHost.getDoHits()
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    q.communityPage.getOwnedPage.mockResolvedValueOnce(
      basePage({ title: "Ops Tracker", archiveAttachmentId: "att_archive_9" }),
    )
    const compatBot = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(compatBot.status).toBe(200)
    await expect(compatBot.json()).resolves.toEqual({
      pageId: "pg_int_1",
      title: "Ops Tracker",
      state: {},
      version: 0,
      updatedAt: null,
      updatedBy: null,
      canWrite: false,
      archiveAttachmentId: "att_archive_9",
    })
    expect(kvHost.getDoHits()).toBe(doHitsBeforeState)

    // Rolling-upgrade & PII-gate primary freshness: both GET /:id/kv?meta=1 (bot) and GET /:id/state
    // must read getPrimaryDb() directly even when D1 replica holds a non-null stale archiveAttachmentId/title
    const byDbKind = (db: unknown) => (db as { kind?: string })?.kind === "primary-db"
      ? basePage({ title: "Fresh After Write", archiveAttachmentId: "att_archive_fresh" })
      : basePage({ title: "Stale Replica", archiveAttachmentId: "att_archive_stale" })

    q.communityPage.getReadableResource.mockClear()
    q.communityPage.getReadableResource.mockImplementationOnce((db: unknown) => Promise.resolve(byDbKind(db)))
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const freshKvMeta = await app.request("https://alook.ai/api/community/pages/pg_int_1/kv?meta=1", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(freshKvMeta.status).toBe(200)
    await expect(freshKvMeta.json()).resolves.toMatchObject({
      title: "Fresh After Write",
      archiveAttachmentId: "att_archive_fresh",
    })
    expect(q.communityPage.getReadableResource).toHaveBeenCalledTimes(1)
    expect((q.communityPage.getReadableResource.mock.calls[0]?.[0] as { kind?: string })?.kind).toBe("primary-db")

    q.communityPage.getOwnedPage.mockClear()
    q.communityPage.getOwnedPage.mockImplementationOnce((db: unknown) => Promise.resolve(byDbKind(db)))
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const freshCompatState = await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(freshCompatState.status).toBe(200)
    await expect(freshCompatState.json()).resolves.toMatchObject({
      pageId: "pg_int_1",
      title: "Fresh After Write",
      state: {},
      archiveAttachmentId: "att_archive_fresh",
    })
    expect(q.communityPage.getOwnedPage).toHaveBeenCalledTimes(1)
    expect((q.communityPage.getOwnedPage.mock.calls[0]?.[0] as { kind?: string })?.kind).toBe("primary-db")
    expect(kvHost.getDoHits()).toBe(doHitsBeforeState + 1)

    // Foreign bot, non-page types, humans, PUT /:id/state, and public /:token/state all get 404
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "foreign_bot", ownerUserId: "other_owner", machineId: "m2", isActive: true },
    })
    q.communityPage.getOwnedPage.mockResolvedValueOnce(null)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      headers: { Authorization: "Bearer crk_ext_tok" },
    }, env)).status).toBe(404)

    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    q.communityPage.getOwnedPage.mockResolvedValueOnce(basePage({ type: "docs" }))
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)).status).toBe(404)

    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      headers: contractHeaders({ Cookie: humanCookie() }),
    }, env)).status).toBe(404)
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/state", {
      method: "PUT",
      headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
      body: JSON.stringify({ baseVersion: 0, patch: {} }),
    }, env)).status).toBe(404)
    expect((await app.request(`https://alook.ai/api/public/pages/${"P".repeat(43)}/state`, {}, env)).status).toBe(404)
  })

  it("enforces P0-1 Hide My Bots & neutral non-oracle copy across /viewer-token and POST /:id/send (server & Group DM)", async () => {
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "member_1", email: "member@example.test" }),
    )
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage({ channelType: "text", channelServerId: "srv_1" }))
    q.communityPage.isExplicitPageWriter.mockResolvedValue(true)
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

    // (a) Forwarded Page reader -> canWrite: false, POST /send -> 403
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
    expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/send?sourceMessageId=msg_1", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "From forward" }),
    }, env)).status).toBe(403)

    // (b) Read-only member of postingPolicy='admins' channel -> canWrite: false, POST /send -> 403
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage())
    mockCommAccess.mockResolvedValue({ ok: false, status: 403, error: "admins only" })
    const roViewer = await app.request("https://alook.ai/api/community/pages/pg_int_1/viewer-token", {
      method: "POST",
      headers: contractHeaders({ Cookie: humanCookie("tok_member"), "Content-Type": "application/json" }),
      body: JSON.stringify({ sourceMessageId: "msg_1" }),
    }, env)
    await expect(roViewer.json()).resolves.toMatchObject({ canWrite: false, canSend: false, botName: null })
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

  it("delivers POST /:id/send via private inbox with kv hint and cleans pending inbox on delete", async () => {
    q.communityPage.getReadableResource.mockResolvedValue(basePage())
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
    expect(q.communityBotPrivateInbox.enqueuePrivateInboxEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ promptText: expect.stringContaining("$ALOOK_CLI page kv get --id pg_int_1") }),
    )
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
  })

  it("rejects docs/slides/dashboard on /kv and /send, and enforces bot surface/ban isolation", async () => {
    for (const nonPageType of ["docs", "slides", "dashboard", "skill"] as const) {
      q.communityPage.getReadableResource.mockResolvedValue(basePage({ type: nonPageType }))
      q.communityPage.getReadablePage.mockResolvedValue(linkedPage({ type: nonPageType }))
      q.communityPage.getPageByPublicShareToken.mockResolvedValue(basePage({ type: nonPageType, publicShareToken: "Q".repeat(43) }))

      expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
        headers: contractHeaders({ Cookie: humanCookie() }),
      }, env)).status).toBe(404)
      expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/kv", {
        method: "POST",
        headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
        body: JSON.stringify({ op: "set", key: "a", value: 1 }),
      }, env)).status).toBe(404)
      expect((await app.request("https://alook.ai/api/community/pages/pg_int_1/send", {
        method: "POST",
        headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
        body: JSON.stringify({ text: "wake bot" }),
      }, env)).status).toBe(404)

      const vt = await app.request("https://alook.ai/api/community/pages/pg_int_1/viewer-token", {
        method: "POST",
        headers: contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" }),
        body: JSON.stringify({ sourceMessageId: "msg_1" }),
      }, env)
      expect(vt.status).toBe(200)
      await expect(vt.json()).resolves.toMatchObject({ canWrite: false, canSend: false, botName: null })
    }

    // External member (explicit writer) hitting Page whose creator bot lacks surface access or is banned
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "member_1", email: "member@example.test" }),
    )
    q.communityPage.getReadablePage.mockResolvedValue(linkedPage())
    q.communityPage.isExplicitPageWriter.mockResolvedValue(true)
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
  it("treats type: 'game' identically to 'page' for /kv, /viewer-token, /send, and compat /state", async () => {
    const token = "G".repeat(43)
    const game = basePage({
      id: "pg_game_1", type: "game", title: "Space Duel", publicShareToken: token, archiveAttachmentId: "att_game_9",
    })
    q.communityPage.getReadableResource.mockResolvedValue(game)
    q.communityPage.getOwnedPage.mockResolvedValue(game)
    q.communityPage.getPageByPublicShareToken.mockResolvedValue(game)
    const hdrs = contractHeaders({ Cookie: humanCookie(), "Content-Type": "application/json" })

    const kvSet = await app.request("https://alook.ai/api/community/pages/pg_game_1/kv", {
      method: "POST", headers: hdrs, body: JSON.stringify({ op: "set", key: "round", value: 2 }),
    }, env)
    expect(kvSet.status).toBe(200)
    await expect(kvSet.json()).resolves.toEqual({ key: "round", value: 2 })

    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const kvGet = await app.request("https://alook.ai/api/community/pages/pg_game_1/kv?meta=1", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(kvGet.status).toBe(200)
    await expect(kvGet.json()).resolves.toMatchObject({
      entries: { round: 2 }, title: "Space Duel", archiveAttachmentId: "att_game_9",
    })

    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const compatState = await app.request("https://alook.ai/api/community/pages/pg_game_1/state", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, env)
    expect(compatState.status).toBe(200)
    await expect(compatState.json()).resolves.toMatchObject({
      pageId: "pg_game_1", title: "Space Duel", archiveAttachmentId: "att_game_9",
    })

    const vt = await app.request("https://alook.ai/api/community/pages/pg_game_1/viewer-token", {
      method: "POST", headers: hdrs, body: "{}",
    }, env)
    expect(vt.status).toBe(200)
    expect(await vt.json()).toMatchObject({ canSend: true, botName: "Cecilia" })

    q.communityBotPrivateInbox.enqueuePrivateInboxEvent.mockResolvedValueOnce({
      deduped: false, event: { id: "bpi_game_1" },
    })
    mockDispatchBotWebhookDelivery.mockResolvedValueOnce({
      outcome: "dispatched", delivery: { id: "bpi_game_1" },
    })
    const sent = await app.request("https://alook.ai/api/community/pages/pg_game_1/send", {
      method: "POST", headers: hdrs, body: JSON.stringify({ text: "GG!" }),
    }, env)
    expect(sent.status).toBe(200)
    expect(await sent.json()).toMatchObject({ delivered: true, status: "dispatched", eventId: "bpi_game_1" })
  })
})
