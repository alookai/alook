import { createCipheriv, createHash, createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  DEFAULT_BOT_IM_CONFIG,
  type StoredBotWebhook,
} from "@alook/shared"
import { OPEN_ARTIFACT_FRAME_ALLOW } from "@alook/shared/public-share-constants"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mockCheckRateLimit = vi.fn()
const mockGetSessionWithUserByToken = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotWebhookByTokenHash = vi.fn()
const mockGetBotWebhookById = vi.fn()
const mockUpdateBotWebhook = vi.fn()
const mockCreateBotWebhookDelivery = vi.fn()
const mockGetLatestDeliveryForWebhook = vi.fn()
const mockGetOwnedPage = vi.fn()
const mockSetPagePublicShareToken = vi.fn()
const mockRequireChannelAccess = vi.fn()
const mockDeleteChannelMember = vi.fn()
const mockTransitionMachineSessionEpoch = vi.fn()
const mockGetAuthSession = vi.fn()
const mockGetCoMemberUserIds = vi.fn()
const mockGetVisibleBotCoMemberUserIds = vi.fn()
const mockGetFriendUserIds = vi.fn()
const mockListDmPeerUserIds = vi.fn()
const mockListGroupDmPeerUserIds = vi.fn()
const mockGetBilling = vi.fn()
const mockGetEffectivePlan = vi.fn()
const mockGetDefaultPlan = vi.fn()
const mockApplyBillingPlan = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockListPrices = vi.fn()
const mockProbeAvailableDiscriminator = vi.fn()

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

vi.mock("../services/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/permissions")>()
  return {
    ...actual,
    requireChannelAccess: (...args: unknown[]) => mockRequireChannelAccess(...args),
  }
})

vi.mock("../services/better-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/better-auth")>()
  return {
    ...actual,
    getAuth: vi.fn(() => ({
      api: {
        getSession: (...args: unknown[]) => mockGetAuthSession(...args),
      },
    })),
  }
})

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
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
        probeAvailableDiscriminator: (...args: unknown[]) => mockProbeAvailableDiscriminator(...args),
      },
      communityBotWebhook: {
        ...actual.queries.communityBotWebhook,
        getBotWebhookByTokenHash: (...args: unknown[]) => mockGetBotWebhookByTokenHash(...args),
        getBotWebhookById: (...args: unknown[]) => mockGetBotWebhookById(...args),
        updateBotWebhook: (...args: unknown[]) => mockUpdateBotWebhook(...args),
        createBotWebhookDelivery: (...args: unknown[]) => mockCreateBotWebhookDelivery(...args),
        getLatestDeliveryForWebhook: (...args: unknown[]) => mockGetLatestDeliveryForWebhook(...args),
      },
      communityPage: {
        ...actual.queries.communityPage,
        getOwnedPage: (...args: unknown[]) => mockGetOwnedPage(...args),
        setPagePublicShareToken: (...args: unknown[]) => mockSetPagePublicShareToken(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        deleteChannelMemberAndChildParticipants: (...args: unknown[]) => mockDeleteChannelMember(...args),
      },
      communityMachineSession: {
        ...actual.queries.communityMachineSession,
        transitionMachineSessionEpoch: (...args: unknown[]) =>
          mockTransitionMachineSessionEpoch(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getCoMemberUserIds: (...args: unknown[]) => mockGetCoMemberUserIds(...args),
        getVisibleBotCoMemberUserIds: (...args: unknown[]) => mockGetVisibleBotCoMemberUserIds(...args),
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        getFriendUserIds: (...args: unknown[]) => mockGetFriendUserIds(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        listDmPeerUserIds: (...args: unknown[]) => mockListDmPeerUserIds(...args),
        listGroupDmPeerUserIds: (...args: unknown[]) => mockListGroupDmPeerUserIds(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
      },
      billing: {
        ...actual.queries.billing,
        getBilling: (...args: unknown[]) => mockGetBilling(...args),
        getEffectivePlan: (...args: unknown[]) => mockGetEffectivePlan(...args),
        getDefaultPlan: (...args: unknown[]) => mockGetDefaultPlan(...args),
        applyBillingPlan: (...args: unknown[]) => mockApplyBillingPlan(...args),
        listPrices: (...args: unknown[]) => mockListPrices(...args),
      },
    },
  }
})

import { app } from "../app"
import { createAuth } from "../services/better-auth"
import { reconcileBilling } from "../services/billing/reconcile"
import { encryptOutboundImCreds } from "../services/bot-im-control"
import { executeCreateBotWebhook, executeUpdateBotWebhook } from "../services/bot-webhook-mutations"
import { getConditionalMediaResponse } from "../services/r2-conditional-media"
import { uploadCommunityImageFile } from "../services/server-icon-upload"
import { ingestBotWebhook } from "../services/webhooks/bot-webhook-ingest"

const SECRET = "redteam-20261218-test-secret-0123456789"
const PAGE_SERVICE_KEY = "page-host-service-secret-key-0123456789abcdef"

function makeCookie(token = "tok_human"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    NODE_ENV: "production",
    BETTER_AUTH_URL: "https://alook.ai",
    BETTER_AUTH_SECRET: SECRET,
    ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
    ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
    ALOOK_PAGE_SERVICE_KEY: PAGE_SERVICE_KEY,
    WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ allowed: true })) } as unknown as Fetcher,
    ...overrides,
  } as ApiEnv
}

function encryptFeishuBytes(encryptKey: string, plaintext: Buffer): string {
  const key = createHash("sha256").update(encryptKey, "utf8").digest()
  const iv = Buffer.alloc(16, 7)
  const cipher = createCipheriv("aes-256-cbc", key, iv)
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([iv, ct]).toString("base64")
}

describe("RedTeam 2026-12-18 defensive hardening regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockProbeAvailableDiscriminator.mockResolvedValue("1234")
    mockListPrices.mockResolvedValue([])
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u_owner",
      email: "owner@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockUpdateBotWebhook.mockImplementation(async (_db, _owner, _bot, _id, patch: { config?: unknown }) => ({
      id: "wh_fs_1",
      ownerUserId: "u_owner",
      botUserId: "bot_1",
      name: "Feishu",
      provider: "feishu",
      category: "im",
      transport: "cloud_webhook",
      tokenHash: "hash",
      signingSecretEnc: null,
      outboundCredsEnc: "enc",
      config: patch.config ?? { ...DEFAULT_BOT_IM_CONFIG },
      eventFilter: null,
      payloadFilter: null,
      coalesce: null,
      instruction: "",
      enabled: true,
      lastTriggeredAtMs: null,
      createdAtMs: 1,
      updatedAtMs: 2,
    }))
    mockGetLatestDeliveryForWebhook.mockResolvedValue(null)
  })

  it("[Item 3] enforces webhook:ingestIp before per-token webhook:ingest shard tracking", async () => {
    const env = makeEnv()
    mockCheckRateLimit.mockImplementationOnce(async (_env, name: string) => {
      expect(name).toBe("webhook:ingestIp")
      return { allowed: false, retryAfterSec: 42 }
    })

    const res = await ingestBotWebhook(
      new Request("https://alook.ai/api/webhooks/bot/bwh_randomtoken1234567890", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.77" },
        body: "{}",
      }),
      env,
      "bwh_randomtoken1234567890",
    )

    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("42")
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(env, "webhook:ingestIp", expect.any(String))
    expect(mockGetBotWebhookByTokenHash).not.toHaveBeenCalled()
  })

  it("[Item 6] collapses unsigned Feishu failures to uniform 401, blocks post-verified unsigned verification, and clears feishuVerifiedAtMs on rotation", async () => {
    const env = makeEnv()
    const encryptKey = "feishu-encrypt-secret-key"
    const outboundCredsEnc = await encryptOutboundImCreds(env, {
      platform: "feishu",
      appId: "cli_123",
      appSecret: "app_sec",
      verificationToken: "vt_123",
      encryptKey,
    })
    const baseWebhook: StoredBotWebhook = {
      id: "wh_fs_1",
      ownerUserId: "u_owner",
      botUserId: "bot_1",
      name: "Feishu",
      provider: "feishu",
      category: "im",
      transport: "cloud_webhook",
      tokenHash: "hash",
      signingSecretEnc: null,
      outboundCredsEnc,
      config: { ...DEFAULT_BOT_IM_CONFIG },
      eventFilter: null,
      payloadFilter: null,
      coalesce: null,
      instruction: "",
      enabled: true,
      lastTriggeredAtMs: null,
      createdAtMs: 1,
      updatedAtMs: 1,
    }
    mockGetBotWebhookByTokenHash.mockResolvedValue(baseWebhook)
    const token = "bwh_1234567890abcdef1234567890abcdef"

    const badPadding = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        body: JSON.stringify({ encrypt: Buffer.alloc(32, 0xaa).toString("base64") }),
      }),
      env,
      token,
    )
    const validPadBadJson = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        body: JSON.stringify({ encrypt: encryptFeishuBytes(encryptKey, Buffer.from("not-json")) }),
      }),
      env,
      token,
    )
    const wrongType = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        body: JSON.stringify({
          encrypt: encryptFeishuBytes(encryptKey, Buffer.from(JSON.stringify({ type: "event_callback" }))),
        }),
      }),
      env,
      token,
    )
    const wrongToken = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        body: JSON.stringify({
          encrypt: encryptFeishuBytes(
            encryptKey,
            Buffer.from(JSON.stringify({ type: "url_verification", token: "wrong", challenge: "c1" })),
          ),
        }),
      }),
      env,
      token,
    )

    for (const res of [badPadding, validPadBadJson, wrongType, wrongToken]) {
      expect(res.status).toBe(401)
      await expect(res.json()).resolves.toEqual({ error: "invalid webhook request" })
    }

    // Once feishuVerifiedAtMs is recorded, unsigned url_verification is rejected
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce({
      ...baseWebhook,
      config: { ...DEFAULT_BOT_IM_CONFIG, feishuVerifiedAtMs: 1700000000000 },
    })
    const postVerifiedRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        body: JSON.stringify({
          encrypt: encryptFeishuBytes(
            encryptKey,
            Buffer.from(JSON.stringify({ type: "url_verification", token: "vt_123", challenge: "c2" })),
          ),
        }),
      }),
      env,
      token,
    )
    expect(postVerifiedRes.status).toBe(401)

    // encryptKey requires verificationToken on create
    const createMissingVt = await executeCreateBotWebhook(
      env,
      {} as never,
      { url: "https://alook.ai/api/community/bots/bot_1/webhooks" },
      "u_owner",
      { id: "bot_1", machineId: null },
      {
        name: "Feishu",
        provider: "feishu",
        feishuAppId: "cli_123",
        feishuAppSecret: "app_sec",
        feishuEncryptKey: "enc_only",
      } as never,
    )
    expect(createMissingVt).toMatchObject({ ok: false, status: 400 })

    // No-op credential update (identical values) preserves feishuVerifiedAtMs
    mockUpdateBotWebhook.mockClear()
    mockGetBotWebhookById.mockResolvedValueOnce({
      ...baseWebhook,
      config: { ...DEFAULT_BOT_IM_CONFIG, feishuAppId: "cli_123", feishuVerifiedAtMs: 1700000000000 },
    })
    const noopUpdate = await executeUpdateBotWebhook(
      env,
      {} as never,
      { url: "https://alook.ai/api/community/bots/bot_1/webhooks/wh_fs_1" },
      "u_owner",
      { id: "bot_1", machineId: null },
      "wh_fs_1",
      { feishuEncryptKey: encryptKey },
    )
    expect(noopUpdate.ok).toBe(true)
    expect(mockUpdateBotWebhook).toHaveBeenCalledWith(
      expect.anything(),
      "u_owner",
      "bot_1",
      "wh_fs_1",
      expect.objectContaining({ hasConfig: false }),
    )

    // Updating encryptKey to a new value clears feishuVerifiedAtMs so user can re-verify
    mockUpdateBotWebhook.mockClear()
    mockGetBotWebhookById.mockResolvedValueOnce({
      ...baseWebhook,
      config: { ...DEFAULT_BOT_IM_CONFIG, feishuAppId: "cli_123", feishuVerifiedAtMs: 1700000000000 },
    })
    const rotated = await executeUpdateBotWebhook(
      env,
      {} as never,
      { url: "https://alook.ai/api/community/bots/bot_1/webhooks/wh_fs_1" },
      "u_owner",
      { id: "bot_1", machineId: null },
      "wh_fs_1",
      { feishuEncryptKey: "new-encrypt-key" },
    )
    expect(rotated.ok).toBe(true)
    expect(mockUpdateBotWebhook).toHaveBeenCalledWith(
      expect.anything(),
      "u_owner",
      "bot_1",
      "wh_fs_1",
      expect.objectContaining({
        hasConfig: true,
        config: expect.objectContaining({ feishuVerifiedAtMs: null }),
      }),
    )
  })

  it("[Item 5] clears D1 first, forwards tokenHash, and rolls back D1 on 503 when page-host invalidation fails", async () => {
    const callOrder: string[] = []
    const capturedBodies: Array<{ tokenHash?: string }> = []
    const pageHostFetch = vi.fn(async (req: Request) => {
      callOrder.push("invalidate")
      capturedBodies.push((await req.json()) as { tokenHash?: string })
      return new Response("storage error", { status: 503 })
    })
    const env = makeEnv({
      ALOOK_PAGE_HOST: { fetch: pageHostFetch } as unknown as Fetcher,
    })
    const prevToken = "existing_secret_token_0123456789abcdef"
    mockGetOwnedPage.mockResolvedValueOnce({
      id: "page_1",
      artifactId: "art_html12345678",
      type: "page",
      publicShareToken: prevToken,
    })
    mockSetPagePublicShareToken.mockImplementation(async (_db, _pageId, _owner, token: string | null) => {
      callOrder.push(`d1:${token === null ? "clear" : "restore"}`)
      return { id: "page_1", artifactId: "art_html12345678", publicShareToken: token }
    })

    const res = await app.fetch(
      new Request("https://alook.ai/api/community/pages/page_1/share", {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ publicAccess: false }),
      }),
      env,
    )

    expect(res.status).toBe(503)
    expect(callOrder).toEqual(["d1:clear", "invalidate", "d1:restore"])
    expect(capturedBodies[0]?.tokenHash).toMatch(/^[0-9a-f]{24}$/)
    expect(mockSetPagePublicShareToken).toHaveBeenLastCalledWith(
      expect.anything(),
      "page_1",
      "u_owner",
      prevToken,
    )
  })

  it("[Item 7 #9, #14, #18] blocks /api/auth/update-user, strips untrusted image updates, fails closed on session.create DB errors, rejects bot/deleted WS tokens, and omits clipboard-read", async () => {
    const env = makeEnv()

    // #14 clipboard-read removed
    expect(OPEN_ARTIFACT_FRAME_ALLOW).not.toContain("clipboard-read")

    // #9 /api/auth/update-user blocked
    const updateRes = await app.fetch(
      new Request("https://alook.ai/api/auth/update-user", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: makeCookie() },
        body: JSON.stringify({ image: "https://tracker.example/pixel.png" }),
      }),
      env,
    )
    expect(updateRes.status).toBe(404)

    // #1 /api/auth/config localPasswordRequired + Better Auth rateLimit + lh[3-6] Google avatar
    const selfHostedCfg = await app.fetch(
      new Request("https://alook.ai/api/auth/config"),
      makeEnv({ NODE_ENV: "development", ALOOK_SELF_HOSTED: "1" }),
    )
    await expect(selfHostedCfg.json()).resolves.toMatchObject({
      isProd: false,
      localPasswordRequired: true,
    })
    const prodCfg = await app.fetch(new Request("https://alook.ai/api/auth/config"), env)
    await expect(prodCfg.json()).resolves.toMatchObject({
      isProd: true,
      localPasswordRequired: false,
    })
    const devCfg = await app.fetch(
      new Request("https://alook.ai/api/auth/config"),
      makeEnv({ NODE_ENV: "development" }),
    )
    await expect(devCfg.json()).resolves.toMatchObject({
      isProd: false,
      localPasswordRequired: false,
    })

    // #9 & #18 better-auth hooks
    const capture = vi.fn((options: unknown) => options)
    createAuth(makeEnv({ NODE_ENV: "development", ALOOK_SELF_HOSTED: "1" }), {
      betterAuth: capture as never,
      getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
    })
    const opts = capture.mock.calls[0]?.[0] as {
      rateLimit: { enabled: boolean }
      databaseHooks: {
        user: {
          create: { before: (user: Record<string, unknown>) => Promise<{ data: Record<string, unknown> }> }
          update: { before: (data: Record<string, unknown>) => Promise<{ data: Record<string, unknown> } | undefined> }
        }
        session: { create: { before: (session: { userId: string }) => Promise<unknown> } }
      }
    }
    expect(opts.rateLimit.enabled).toBe(true)

    const createdBadImg = await opts.databaseHooks.user.create.before({
      id: "u_new",
      email: "new@example.com",
      name: "New",
      image: "https://tracker.example/x.png",
    })
    expect(createdBadImg.data.image).toBeNull()

    const keptGoogleLh5 = await opts.databaseHooks.user.update.before({
      image: "https://lh5.googleusercontent.com/a/avatar123",
    })
    expect(keptGoogleLh5).toBeUndefined()

    const stripped = await opts.databaseHooks.user.update.before({
      name: "Alice",
      image: "https://evil.example/beacon.png",
    })
    expect(stripped?.data).not.toHaveProperty("image")

    const keptLocal = await opts.databaseHooks.user.update.before({
      image: "/api/community/users/u_1/avatar?v=2",
    })
    expect(keptLocal).toBeUndefined()

    mockGetUserInternal.mockRejectedValueOnce(new Error("D1 unavailable"))
    const sessionCreateResult = await opts.databaseHooks.session.create.before({ userId: "u_1" })
    expect(sessionCreateResult).toBe(false)

    // #18 GET /api/ws/token rejects bot and soft-deleted sessions
    for (const badUser of [
      { id: "bot_1", isBot: true, deletedAt: null },
      { id: "u_del", isBot: false, deletedAt: "2026-01-01T00:00:00Z" },
    ]) {
      mockGetAuthSession.mockResolvedValueOnce(
        Response.json({ session: { token: "tok_bad" }, user: badUser }),
      )
      const wsTokRes = await app.fetch(new Request("https://alook.ai/api/ws/token"), env)
      expect(wsTokRes.status).toBe(401)
    }
  })

  it("[Item 7 #11] rejects DELETE /api/community/channels/:id/members/:userId on 1:1 DMs", async () => {
    const env = makeEnv()
    mockRequireChannelAccess.mockResolvedValueOnce({
      ok: true,
      value: {
        channel: { id: "dm_1", type: "dm", serverId: null, creatorId: "u_owner", parentMessageId: null },
        isPrivate: true,
        isCreator: true,
      },
    })

    const res = await app.fetch(
      new Request("https://alook.ai/api/community/channels/dm_1/members/u_owner", {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
      env,
    )
    expect(res.status).toBe(400)
    expect(mockDeleteChannelMember).not.toHaveBeenCalled()
  })

  it("[Item 7 #19] rejects disguised HTML avatar uploads via magic-byte sniffing and sets nosniff + sandbox CSP on media responses", async () => {
    const putMock = vi.fn(async () => {})
    const form = new FormData()
    form.append("file", new File(["<svg onload=alert(1)>"], "evil.png", { type: "image/png" }))
    const badRes = await uploadCommunityImageFile(
      new Request("https://alook.ai/api/community/users/me/avatar", { method: "POST", body: form }),
      { put: putMock } as unknown as R2Bucket,
      { id: "f1", key: "user-avatar/u1/f1", url: "/api/community/users/u1/avatar", label: "avatar" },
    )
    expect(badRes).toMatchObject({ ok: false, status: 400 })
    expect(putMock).not.toHaveBeenCalled()

    const mediaRes = await getConditionalMediaResponse(
      {
        get: vi.fn(async () => ({
          httpEtag: '"etag-1"',
          httpMetadata: { contentType: "image/png" },
          body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        })),
      } as unknown as R2Bucket,
      "user-avatar/u1/f1",
      new Request("https://alook.ai/api/community/users/u1/avatar"),
      { cacheControl: "private, max-age=60" },
    )
    expect(mediaRes?.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(mediaRes?.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
  })

  it("[Item 7 #20] hides internal error details on POST /api/community/daemon/activate", async () => {
    const env = makeEnv()
    mockTransitionMachineSessionEpoch.mockRejectedValueOnce(
      new Error("SQLITE_CONSTRAINT: secret table internal_tokens"),
    )

    const res = await app.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        headers: {
          Authorization: "Bearer cmt_pairing_token_1234567890",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hostname: "mac",
          platform: "darwin",
          arch: "arm64",
          deviceFingerprint: "a".repeat(64),
        }),
      }),
      env,
    )
    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toEqual({ error: "activate failed" })
  })

  it("[Item 7 #20] uses getVisibleBotCoMemberUserIds (never getCoMemberUserIds) when billing downgrade deactivates a bot", async () => {
    const wsFetch = vi.fn(async () => Response.json({ ok: true }))
    const env = makeEnv({ WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher })
    mockGetBilling.mockResolvedValueOnce({
      userId: "u_owner",
      customerId: null,
      subscriptionId: null,
      subscription: null,
      checkoutAttempt: null,
    })
    mockGetEffectivePlan.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      isFounder: false,
    })
    mockGetUserInternal.mockResolvedValueOnce({ id: "u_owner", deletedAt: null, isBot: false })
    mockListPrices.mockResolvedValueOnce([])
    mockGetDefaultPlan.mockResolvedValueOnce({ id: "free", displayName: "Free" })
    mockApplyBillingPlan.mockResolvedValueOnce({
      applied: true,
      deactivatedBotIds: ["bot_hidden"],
      disconnectedMachines: [],
    })
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot_hidden", isActive: false, machineId: null })
    mockGetVisibleBotCoMemberUserIds.mockResolvedValueOnce(["u_allowed_member"])
    mockGetFriendUserIds.mockResolvedValueOnce([])
    mockListDmPeerUserIds.mockResolvedValueOnce([])
    mockListGroupDmPeerUserIds.mockResolvedValueOnce([])

    const outcome = await reconcileBilling(
      {} as never,
      {} as never,
      env,
      "u_owner",
    )
    expect(outcome).toBe("applied")
    expect(mockGetVisibleBotCoMemberUserIds).toHaveBeenCalledWith(expect.anything(), "bot_hidden")
    expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
  })
})
