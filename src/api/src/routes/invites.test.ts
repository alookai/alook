import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockGetInviteByToken = vi.fn()
const mockGetServer = vi.fn()
const mockCountMembers = vi.fn()
const mockGetUsersByIds = vi.fn()
const mockListMembers = vi.fn()
const mockGetLiveHumanAvatarState = vi.fn()
const mockGetLiveBotAvatar = vi.fn()

vi.mock("../services/db", () => ({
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
      communityInvite: {
        ...actual.queries.communityInvite,
        getInviteByToken: (...args: unknown[]) => mockGetInviteByToken(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        getServer: (...args: unknown[]) => mockGetServer(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        countMembers: (...args: unknown[]) => mockCountMembers(...args),
        listMembers: (...args: unknown[]) => mockListMembers(...args),
      },
      user: {
        ...actual.queries.user,
        getUsersByIds: (...args: unknown[]) => mockGetUsersByIds(...args),
        getLiveHumanAvatarState: (...args: unknown[]) => mockGetLiveHumanAvatarState(...args),
        getLiveUserAvatarState: async (db: unknown, userId: string) => {
          const isBot = userId.startsWith("b_")
          const state = isBot
            ? await mockGetLiveBotAvatar(db, userId)
            : await mockGetLiveHumanAvatarState(db, userId)
          return state ? { ...state, isBot } : null
        },
      },
      communityBot: {
        ...actual.queries.communityBot,
        getLiveBotAvatar: (...args: unknown[]) => mockGetLiveBotAvatar(...args),
      },
    },
  }
})

import { app } from "../app"

const SECRET = "invites-media-test-secret"
const CONTRACT = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }

function makeCookie(token = "tok_human"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeBucket(
  entries: Record<string, { bytes: Uint8Array; contentType?: string | null; etag?: string }>,
) {
  const map = new Map(Object.entries(entries))
  const cancel = vi.fn(async () => undefined)
  const get = vi.fn(async (key: string, opts?: { onlyIf?: Headers }) => {
    const found = map.get(key)
    if (!found) return null
    const etag = found.etag ?? `"etag-${key}"`
    const httpMetadata =
      found.contentType === null ? {} : { contentType: found.contentType ?? "image/png" }
    if (opts?.onlyIf?.get("if-none-match") === etag) {
      return { httpEtag: etag, httpMetadata }
    }
    return {
      httpEtag: etag,
      httpMetadata,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(found.bytes)
          controller.close()
        },
        cancel,
      }),
    }
  })
  return {
    cancel,
    get,
    bucket: { get } as unknown as R2Bucket,
  }
}

function makeEnv(
  bucketEntries: Record<string, { bytes: Uint8Array; contentType?: string | null; etag?: string }> = {},
  rateLimitResponse: { allowed: true } | { allowed: false; retryAfterSec: number } = { allowed: true },
) {
  const r2 = makeBucket(bucketEntries)
  const wsFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json(rateLimitResponse),
  )
  const env = {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: r2.bucket,
    WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
  return { env, r2, wsFetch }
}

const ACTIVE_INVITE = {
  id: "inv_1",
  serverId: "s_1",
  createdBy: "u_inviter",
  expiresAt: "2099-01-01T00:00:00.000Z",
  maxUses: 10,
  uses: 2,
}

describe("community invite public media routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u_viewer",
      email: "viewer@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockGetInviteByToken.mockResolvedValue(ACTIVE_INVITE)
    mockGetServer.mockResolvedValue({
      id: "s_1",
      name: "Studio",
      icon: "server-icon/s_1/icon-abc",
      description: "Design studio",
      theme: null,
    })
    mockCountMembers.mockResolvedValue(6)
    mockGetUsersByIds.mockResolvedValue([
      {
        id: "u_inviter",
        name: "Inviter",
        image: "/api/community/users/u_inviter/avatar",
        avatarVersion: 4,
      },
    ])
    mockListMembers.mockResolvedValue([
      {
        userId: "u_human_v",
        userName: "Alice",
        userImage: "/api/community/users/u_human_v/avatar",
        userAvatarVersion: 3,
        userIsBot: false,
      },
      {
        userId: "u_human_legacy",
        userName: "Bob",
        userImage: "/api/community/users/u_human_legacy/avatar",
        userAvatarVersion: 0,
        userIsBot: false,
      },
      {
        userId: "b_bot_v",
        userName: "HelperBot",
        userImage: "/api/community/bots/b_bot_v/avatar",
        userAvatarVersion: 2,
        userIsBot: true,
      },
      {
        userId: "u_external",
        userName: "Carol",
        userImage: "https://cdn.example.test/carol.png",
        userAvatarVersion: 0,
        userIsBot: false,
      },
      {
        userId: "u_beam",
        userName: "Dan",
        userImage: "avatar:beam:dan-seed",
        userAvatarVersion: 0,
        userIsBot: false,
      },
      {
        userId: "u_sixth_overflow",
        userName: "Eve",
        userImage: "/api/community/users/u_sixth_overflow/avatar",
        userAvatarVersion: 1,
        userIsBot: false,
      },
    ])
  })

  it("rewrites internal server icon and human/bot avatar URLs in GET /:token/info for both logged-out and logged-in callers", async () => {
    const { env } = makeEnv()

    for (const headers of [CONTRACT, { ...CONTRACT, Cookie: makeCookie() }]) {
      const res = await app.request(
        "https://alook.ai/api/community/invites/tok+1/info",
        { headers },
        env,
      )
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({
        serverId: "s_1",
        serverName: "Studio",
        serverIcon: "/api/community/invites/tok%2B1/icon?v=server-icon%2Fs_1%2Ficon-abc",
        serverDescription: "Design studio",
        serverTheme: null,
        memberCount: 6,
        memberPreview: [
          { id: "u_human_v", avatar: "/api/community/invites/tok%2B1/avatars/u_human_v?v=3", avatarVersion: 3 },
          { id: "u_human_legacy", avatar: "/api/community/invites/tok%2B1/avatars/u_human_legacy", avatarVersion: 0 },
          { id: "b_bot_v", avatar: "/api/community/invites/tok%2B1/avatars/b_bot_v?v=2", avatarVersion: 2 },
          { id: "u_external", avatar: "https://cdn.example.test/carol.png", avatarVersion: 0 },
          { id: "u_beam", avatar: "avatar:beam:dan-seed", avatarVersion: 0 },
        ],
        inviter: {
          id: "u_inviter",
          name: "Inviter",
          avatar: "/api/community/invites/tok%2B1/avatars/u_inviter?v=4",
          avatarVersion: 4,
        },
      })
    }

    mockGetServer.mockResolvedValueOnce({
      id: "s_1",
      name: "Studio",
      icon: null,
      description: null,
      theme: null,
    })
    mockGetUsersByIds.mockResolvedValueOnce([
      { id: "u_inviter", name: "Inviter", image: null, avatarVersion: 0 },
    ])
    mockListMembers.mockResolvedValueOnce([
      { userId: "u_plain", userName: "Zoe", userImage: null, userAvatarVersion: 0, userIsBot: false },
    ])
    const fallbackRes = await app.request(
      "https://alook.ai/api/community/invites/tok123/info",
      { headers: CONTRACT },
      env,
    )
    expect(fallbackRes.status).toBe(200)
    await expect(fallbackRes.json()).resolves.toMatchObject({
      serverIcon: null,
      memberPreview: [{ id: "u_plain", avatar: "Z", avatarVersion: 0 }],
      inviter: { id: "u_inviter", avatar: "I", avatarVersion: 0 },
    })
  })

  it("returns 404/410 from GET /:token/info for missing, expired, or exhausted invites", async () => {
    const { env } = makeEnv()

    mockGetInviteByToken.mockResolvedValueOnce(null)
    expect(
      (await app.request("https://alook.ai/api/community/invites/missing/info", { headers: CONTRACT }, env)).status,
    ).toBe(404)

    mockGetInviteByToken.mockResolvedValueOnce({
      ...ACTIVE_INVITE,
      expiresAt: "2020-01-01T00:00:00.000Z",
    })
    expect(
      (await app.request("https://alook.ai/api/community/invites/expired/info", { headers: CONTRACT }, env)).status,
    ).toBe(410)

    mockGetInviteByToken.mockResolvedValueOnce({
      ...ACTIVE_INVITE,
      maxUses: 5,
      uses: 5,
    })
    expect(
      (await app.request("https://alook.ai/api/community/invites/used/info", { headers: CONTRACT }, env)).status,
    ).toBe(410)
  })

  it("serves GET/HEAD /:token/icon unauthenticated with 200, 304, and private no-cache headers", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71])
    const { env, r2 } = makeEnv({
      "server-icon/s_1/icon-abc": { bytes, contentType: "image/webp", etag: '"etag-icon"' },
    })

    const res = await app.request(
      "https://alook.ai/api/community/invites/tok123/icon?v=server-icon%2Fs_1%2Ficon-abc",
      { headers: { "cf-connecting-ip": "203.0.113.10" } },
      env,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toBe("image/webp")
    expect(res.headers.get("Cache-Control")).toBe("private, no-cache")
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
    expect(res.headers.get("ETag")).toBe('"etag-icon"')
    expect(res.headers.get("Set-Cookie")).toBeNull()
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)

    const notModified = await app.request(
      "https://alook.ai/api/community/invites/tok123/icon",
      { headers: { "If-None-Match": '"etag-icon"' } },
      env,
    )
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get("Cache-Control")).toBe("private, no-cache")
    expect(notModified.headers.get("Content-Type")).toBe("image/webp")
    expect(notModified.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(notModified.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
    expect(notModified.headers.get("ETag")).toBe('"etag-icon"')

    const headRes = await app.request(
      "https://alook.ai/api/community/invites/tok123/icon",
      { method: "HEAD" },
      env,
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(headRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
    expect(r2.cancel).toHaveBeenCalledOnce()
  })

  it("rejects GET /:token/icon on missing/expired/exhausted invite, missing/unowned/absent icon, and rate limit", async () => {
    const { env } = makeEnv()

    mockGetInviteByToken.mockResolvedValueOnce(null)
    expect((await app.request("https://alook.ai/api/community/invites/missing/icon", {}, env)).status).toBe(404)

    mockGetInviteByToken.mockResolvedValueOnce({ ...ACTIVE_INVITE, expiresAt: "2020-01-01T00:00:00.000Z" })
    expect((await app.request("https://alook.ai/api/community/invites/expired/icon", {}, env)).status).toBe(410)

    mockGetInviteByToken.mockResolvedValueOnce({ ...ACTIVE_INVITE, maxUses: 2, uses: 2 })
    expect((await app.request("https://alook.ai/api/community/invites/used/icon", {}, env)).status).toBe(410)

    mockGetServer.mockResolvedValueOnce({ id: "s_1", icon: null })
    expect((await app.request("https://alook.ai/api/community/invites/tok123/icon", {}, env)).status).toBe(404)

    mockGetServer.mockResolvedValueOnce({ id: "s_1", icon: "server-icon/other_server/stolen" })
    expect((await app.request("https://alook.ai/api/community/invites/tok123/icon", {}, env)).status).toBe(404)

    const missingR2 = await app.request("https://alook.ai/api/community/invites/tok123/icon", {}, env)
    expect(missingR2.status).toBe(404)
    expect(missingR2.headers.get("Cache-Control")).toBe("private, no-store")

    const limitedEnv = makeEnv({}, { allowed: false, retryAfterSec: 33 }).env
    const rateLimited = await app.request("https://alook.ai/api/community/invites/tok123/icon", {}, limitedEnv)
    expect(rateLimited.status).toBe(429)
    expect(rateLimited.headers.get("Retry-After")).toBe("33")
    expect(rateLimited.headers.get("Cache-Control")).toBe("private, no-store")
  })

  it("serves GET /:token/avatars/:userId unauthenticated for inviter, human (versioned+legacy), and bot (versioned+legacy)", async () => {
    const png = new Uint8Array([1, 2, 3, 4])
    const { env } = makeEnv({
      "user-avatar/u_inviter/objects/v4": { bytes: png, contentType: "image/png", etag: '"e-inv"' },
      "user-avatar/u_human_v/objects/v3": { bytes: png, contentType: "image/jpeg", etag: '"e-hv"' },
      "user-avatar/u_human_legacy": { bytes: png, contentType: "image/png", etag: '"e-hl"' },
      "bot-avatar/b_bot_v/objects/v2": { bytes: png, contentType: "image/webp", etag: '"e-bv"' },
      "bot-avatar/b_bot_legacy": { bytes: png, contentType: "image/png", etag: '"e-bl"' },
    })

    mockGetLiveHumanAvatarState.mockResolvedValueOnce({
      id: "u_inviter",
      image: "/api/community/users/u_inviter/avatar",
      avatarVersion: 4,
      avatarObjectKey: "user-avatar/u_inviter/objects/v4",
    })
    const inviterRes = await app.request(
      "https://alook.ai/api/community/invites/tok123/avatars/u_inviter?v=4",
      {},
      env,
    )
    expect(inviterRes.status).toBe(200)
    expect(inviterRes.headers.get("Cache-Control")).toBe("private, no-cache")
    expect(inviterRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(inviterRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
    expect(inviterRes.headers.get("ETag")).toBe('"e-inv"')
    expect(mockListMembers).not.toHaveBeenCalled()

    mockGetLiveHumanAvatarState.mockResolvedValueOnce({
      id: "u_human_v",
      image: "/api/community/users/u_human_v/avatar",
      avatarVersion: 3,
      avatarObjectKey: "user-avatar/u_human_v/objects/v3",
    })
    const humanVersioned = await app.request(
      "https://alook.ai/api/community/invites/tok123/avatars/u_human_v?v=3",
      { headers: { "If-None-Match": '"e-hv"' } },
      env,
    )
    expect(humanVersioned.status).toBe(304)
    expect(humanVersioned.headers.get("Cache-Control")).toBe("private, no-cache")
    expect(humanVersioned.headers.get("Content-Type")).toBe("image/jpeg")
    expect(humanVersioned.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(humanVersioned.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")

    mockGetLiveHumanAvatarState.mockResolvedValueOnce({
      id: "u_human_legacy",
      image: "/api/community/users/u_human_legacy/avatar",
      avatarVersion: 0,
      avatarObjectKey: null,
    })
    const humanLegacy = await app.request(
      "https://alook.ai/api/community/invites/tok123/avatars/u_human_legacy",
      {},
      env,
    )
    expect(humanLegacy.status).toBe(200)
    expect(humanLegacy.headers.get("ETag")).toBe('"e-hl"')

    mockGetLiveBotAvatar.mockResolvedValueOnce({
      id: "b_bot_v",
      image: "/api/community/bots/b_bot_v/avatar",
      avatarVersion: 2,
      avatarObjectKey: "bot-avatar/b_bot_v/objects/v2",
    })
    const botVersioned = await app.request(
      "https://alook.ai/api/community/invites/tok123/avatars/b_bot_v?v=2",
      {},
      env,
    )
    expect(botVersioned.status).toBe(200)
    expect(botVersioned.headers.get("Content-Type")).toBe("image/webp")
    expect(botVersioned.headers.get("Cache-Control")).toBe("private, no-cache")

    mockListMembers.mockResolvedValueOnce([
      {
        userId: "b_bot_legacy",
        userName: "LegacyBot",
        userImage: "/api/community/bots/b_bot_legacy/avatar",
        userAvatarVersion: 0,
        userIsBot: true,
      },
    ])
    mockGetLiveBotAvatar.mockResolvedValueOnce({
      id: "b_bot_legacy",
      image: "/api/community/bots/b_bot_legacy/avatar",
      avatarVersion: 0,
      avatarObjectKey: null,
    })
    const botLegacy = await app.request(
      "https://alook.ai/api/community/invites/tok123/avatars/b_bot_legacy",
      {},
      env,
    )
    expect(botLegacy.status).toBe(200)
    expect(botLegacy.headers.get("ETag")).toBe('"e-bl"')
  })

  it("blocks user enumeration, unowned avatar keys, non-internal images, expired invites, and rate limits on /:token/avatars/:userId", async () => {
    const { env } = makeEnv()

    const arbitrary = await app.request(
      "https://alook.ai/api/community/invites/tok123/avatars/u_stranger",
      {},
      env,
    )
    expect(arbitrary.status).toBe(404)
    expect(mockGetLiveHumanAvatarState).not.toHaveBeenCalled()
    expect(mockGetLiveBotAvatar).not.toHaveBeenCalled()

    const beyondPreview = await app.request(
      "https://alook.ai/api/community/invites/tok123/avatars/u_sixth_overflow",
      {},
      env,
    )
    expect(beyondPreview.status).toBe(404)

    mockGetLiveHumanAvatarState.mockResolvedValueOnce({
      id: "u_human_v",
      image: "/api/community/users/u_human_v/avatar",
      avatarVersion: 3,
      avatarObjectKey: "user-avatar/other_user/objects/stolen",
    })
    expect(
      (await app.request("https://alook.ai/api/community/invites/tok123/avatars/u_human_v", {}, env)).status,
    ).toBe(404)

    mockGetLiveHumanAvatarState.mockResolvedValueOnce({
      id: "u_external",
      image: "https://cdn.example.test/carol.png",
      avatarVersion: 0,
      avatarObjectKey: null,
    })
    expect(
      (await app.request("https://alook.ai/api/community/invites/tok123/avatars/u_external", {}, env)).status,
    ).toBe(404)

    mockGetLiveBotAvatar.mockResolvedValueOnce({
      id: "b_bot_v",
      image: "/api/community/bots/b_bot_v/avatar",
      avatarVersion: 2,
      avatarObjectKey: "bot-avatar/b_bot_v/objects/missing-in-r2",
    })
    expect(
      (await app.request("https://alook.ai/api/community/invites/tok123/avatars/b_bot_v", {}, env)).status,
    ).toBe(404)

    mockGetInviteByToken.mockResolvedValueOnce(null)
    expect(
      (await app.request("https://alook.ai/api/community/invites/missing/avatars/u_inviter", {}, env)).status,
    ).toBe(404)

    mockGetInviteByToken.mockResolvedValueOnce({ ...ACTIVE_INVITE, expiresAt: "2020-01-01T00:00:00.000Z" })
    expect(
      (await app.request("https://alook.ai/api/community/invites/expired/avatars/u_inviter", {}, env)).status,
    ).toBe(410)

    mockGetInviteByToken.mockResolvedValueOnce({ ...ACTIVE_INVITE, maxUses: 1, uses: 1 })
    expect(
      (await app.request("https://alook.ai/api/community/invites/used/avatars/u_inviter", {}, env)).status,
    ).toBe(410)

    const limited = makeEnv({}, { allowed: false, retryAfterSec: 17 })
    const rateLimited = await app.request(
      "https://alook.ai/api/community/invites/tok123/avatars/u_inviter",
      { headers: { "CF-Connecting-IP": "2001:db8:abcd:1::10" } },
      { ...limited.env, NODE_ENV: "production" },
    )
    expect(rateLimited.status).toBe(429)
    expect(rateLimited.headers.get("Retry-After")).toBe("17")
    const mediaRateBody = JSON.parse(String(limited.wsFetch.mock.calls[0]?.[1]?.body ?? "{}")) as {
      name?: string
      key?: string
    }
    expect(mediaRateBody.name).toBe("community:inviteMediaIp")
    expect(mediaRateBody.key).toMatch(/^[0-9a-f]{64}$/)
    expect(mediaRateBody.key).not.toContain("2001:db8")

    await app.request(
      "https://alook.ai/api/community/invites/tok123/icon",
      { headers: { "CF-Connecting-IP": "2001:db8:abcd:1::9999" } },
      { ...limited.env, NODE_ENV: "production" },
    )
    const iconRateBody = JSON.parse(String(limited.wsFetch.mock.calls[1]?.[1]?.body ?? "{}")) as {
      name?: string
      key?: string
    }
    expect(iconRateBody.name).toBe("community:inviteMediaIp")
    expect(iconRateBody.key).toBe(mediaRateBody.key)
  })

  it("rejects non-allowlisted or missing R2 content types and strips content-type parameters", async () => {
    const payload = new Uint8Array([60, 115, 118, 103, 62])
    const { env, r2 } = makeEnv({
      "server-icon/s_1/svg-icon": { bytes: payload, contentType: "image/svg+xml", etag: '"e-svg"' },
      "server-icon/s_1/html-icon": { bytes: payload, contentType: "text/html; charset=utf-8", etag: '"e-html"' },
      "server-icon/s_1/missing-mime": { bytes: payload, contentType: null, etag: '"e-null"' },
      "user-avatar/u_inviter/objects/param-png": {
        bytes: payload,
        contentType: "IMAGE/PNG; charset=binary",
        etag: '"e-param"',
      },
    })

    for (const [iconKey, headers] of [
      ["server-icon/s_1/svg-icon", {}],
      ["server-icon/s_1/svg-icon", { "If-None-Match": '"e-svg"' }],
      ["server-icon/s_1/html-icon", {}],
      ["server-icon/s_1/missing-mime", {}],
    ] as const) {
      mockGetServer.mockResolvedValueOnce({ id: "s_1", icon: iconKey })
      const res = await app.request("https://alook.ai/api/community/invites/tok123/icon", { headers }, env)
      expect(res.status, iconKey).toBe(404)
      expect(res.headers.get("Cache-Control"), iconKey).toBe("private, no-store")
    }
    expect(r2.cancel).toHaveBeenCalledTimes(3)

    mockGetLiveHumanAvatarState.mockResolvedValueOnce({
      id: "u_inviter",
      image: "/api/community/users/u_inviter/avatar",
      avatarVersion: 5,
      avatarObjectKey: "user-avatar/u_inviter/objects/param-png",
    })
    const normalizedRes = await app.request(
      "https://alook.ai/api/community/invites/tok123/avatars/u_inviter?v=5",
      {},
      env,
    )
    expect(normalizedRes.status).toBe(200)
    expect(normalizedRes.headers.get("Content-Type")).toBe("image/png")
    expect(normalizedRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(normalizedRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
  })

  it("keeps global server icon and user/bot avatar routes strictly requiring human auth (401 without session)", async () => {
    const { env } = makeEnv()

    expect((await app.request("https://alook.ai/api/community/servers/s_1/icon", {}, env)).status).toBe(401)
    expect((await app.request("https://alook.ai/api/community/users/u_inviter/avatar", {}, env)).status).toBe(401)
    expect((await app.request("https://alook.ai/api/community/bots/b_bot_v/avatar", {}, env)).status).toBe(401)
  })

  it("rate limits POST /:token/join per user and per IP before querying invites", async () => {
    const { env: userLimitedEnv } = makeEnv({}, { allowed: true })
    userLimitedEnv.WS_DO_WORKER = {
      fetch: vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { name?: string }
        if (body.name === "community:inviteJoinUser") {
          return Response.json({ allowed: false, retryAfterSec: 42 })
        }
        return Response.json({ allowed: true })
      }),
    } as unknown as Fetcher

    const userRes = await app.request(
      "https://alook.ai/api/community/invites/tok123/join",
      {
        method: "POST",
        headers: {
          ...CONTRACT,
          Cookie: makeCookie(),
          "CF-Connecting-IP": "198.51.100.12",
        },
      },
      { ...userLimitedEnv, NODE_ENV: "production" },
    )
    expect(userRes.status).toBe(429)
    expect(userRes.headers.get("Retry-After")).toBe("42")
    expect(mockGetInviteByToken).not.toHaveBeenCalled()

    const { env: ipLimitedEnv } = makeEnv({}, { allowed: true })
    ipLimitedEnv.WS_DO_WORKER = {
      fetch: vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { name?: string }
        if (body.name === "community:inviteJoinIp") {
          return Response.json({ allowed: false, retryAfterSec: 95 })
        }
        return Response.json({ allowed: true })
      }),
    } as unknown as Fetcher

    const ipRes = await app.request(
      "https://alook.ai/api/community/invites/tok123/join",
      {
        method: "POST",
        headers: {
          ...CONTRACT,
          Cookie: makeCookie(),
          "CF-Connecting-IP": "198.51.100.13",
        },
      },
      { ...ipLimitedEnv, NODE_ENV: "production" },
    )
    expect(ipRes.status).toBe(429)
    expect(ipRes.headers.get("Retry-After")).toBe("95")
    expect(mockGetInviteByToken).not.toHaveBeenCalled()

    // IPv6 /64 prefix and IPv4-mapped IPv6 normalize to the exact same community:inviteJoinIp bucket key.
    const seenKeys: string[] = []
    const { env: bucketEnv } = makeEnv({}, { allowed: true })
    bucketEnv.WS_DO_WORKER = {
      fetch: vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { name?: string; key?: string }
        if (body.name === "community:inviteJoinIp" && body.key) {
          seenKeys.push(body.key)
          return Response.json({ allowed: false, retryAfterSec: 10 })
        }
        return Response.json({ allowed: true })
      }),
    } as unknown as Fetcher

    for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2::beef", "::ffff:198.51.100.1", "198.51.100.1"]) {
      const res = await app.request(
        "https://alook.ai/api/community/invites/tok123/join",
        {
          method: "POST",
          headers: { ...CONTRACT, Cookie: makeCookie(), "CF-Connecting-IP": ip },
        },
        { ...bucketEnv, NODE_ENV: "production" },
      )
      expect(res.status, ip).toBe(429)
    }
    expect(seenKeys).toHaveLength(4)
    expect(seenKeys[0]).toBe(seenKeys[1])
    expect(seenKeys[2]).toBe(seenKeys[3])
    expect(seenKeys[0]).not.toBe(seenKeys[2])
  })
})
