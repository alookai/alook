import { createCipheriv, createHash, createHmac } from "node:crypto"
import { DEFAULT_BOT_IM_CONFIG, type StoredBotWebhook } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type Stripe from "stripe"
import type { ApiEnv } from "../types"

const mockCheckRateLimit = vi.fn()
const mockGetSessionWithUserByToken = vi.fn()
const mockGetMember = vi.fn()
const mockGetServer = vi.fn()
const mockResolveServerByNameForMember = vi.fn()
const mockGetFriendByHandle = vi.fn()
const mockGetBotWebhookByTokenHash = vi.fn()
const mockUpdateBotWebhook = vi.fn()
const mockCreateBotWebhookDelivery = vi.fn()
const mockGetBotWebhookById = vi.fn()
const mockGetDefaultPlanOffer = vi.fn()
const mockListPrices = vi.fn()
const mockGetPageByPublicShareToken = vi.fn()
const mockUpsertDeletionChallenge = vi.fn()
const mockGetWorkThreadDailyUsage = vi.fn()
const mockListServerInvites = vi.fn()
const mockCreateInvite = vi.fn()
const mockListServerManagerUserIds = vi.fn()

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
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
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        getServer: (...args: unknown[]) => mockGetServer(...args),
        resolveServerByNameForMember: (...args: unknown[]) =>
          mockResolveServerByNameForMember(...args),
      },
      automation: {
        ...actual.queries.automation,
        getFriendByHandle: (...args: unknown[]) => mockGetFriendByHandle(...args),
      },
      communityInvite: {
        ...actual.queries.communityInvite,
        listServerInvites: (...args: unknown[]) => mockListServerInvites(...args),
        createInvite: (...args: unknown[]) => mockCreateInvite(...args),
        listServerManagerUserIds: (...args: unknown[]) => mockListServerManagerUserIds(...args),
      },
      communityBotWebhook: {
        ...actual.queries.communityBotWebhook,
        getBotWebhookByTokenHash: (...args: unknown[]) => mockGetBotWebhookByTokenHash(...args),
        getBotWebhookById: (...args: unknown[]) => mockGetBotWebhookById(...args),
        updateBotWebhook: (...args: unknown[]) => mockUpdateBotWebhook(...args),
        createBotWebhookDelivery: (...args: unknown[]) => mockCreateBotWebhookDelivery(...args),
      },
      billing: {
        ...actual.queries.billing,
        getDefaultPlanOffer: (...args: unknown[]) => mockGetDefaultPlanOffer(...args),
        listPrices: (...args: unknown[]) => mockListPrices(...args),
      },
      communityPage: {
        ...actual.queries.communityPage,
        getPageByPublicShareToken: (...args: unknown[]) => mockGetPageByPublicShareToken(...args),
      },
      accountDeletion: {
        ...actual.queries.accountDeletion,
        upsertDeletionChallenge: (...args: unknown[]) => mockUpsertDeletionChallenge(...args),
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        getWorkThreadDailyUsage: (...args: unknown[]) => mockGetWorkThreadDailyUsage(...args),
      },
    },
  }
})

import { app } from "../app"
import { sendDeletionCode } from "../services/account-deletion-challenge"
import { inviteAutomationFriend } from "../services/automation-invite"
import { clearPublicPricingCache, getPublicPricing } from "../services/billing/catalog"
import { encryptOutboundImCreds } from "../services/bot-im-control"
import { executeCreateBotWebhook, executeUpdateBotWebhook } from "../services/bot-webhook-mutations"
import { verifyFeishuSignature } from "../services/webhooks/bot-im-feishu"
import { ingestBotWebhook } from "../services/webhooks/bot-webhook-ingest"

const SECRET = "redteam-r1-test-secret-0123456789"

function makeCookie(token = "tok_revoked"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeSignedSessionDataCookie(userId = "u1"): string {
  const payload = Buffer.from(
    JSON.stringify({
      session: {
        session: {
          id: "sess_cached",
          token: "tok_revoked",
          userId,
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
        user: {
          id: userId,
          email: "u1@example.test",
          name: "User",
          isBot: false,
        },
      },
      expiresAt: Date.now() + 300_000,
    }),
  ).toString("base64url")
  const sig = createHmac("sha256", SECRET).update(payload).digest("base64")
  return `__Secure-better-auth.session_data=${encodeURIComponent(`${payload}.${sig}`)}`
}

function encryptFeishuBody(encryptKey: string, plaintextJson: string): string {
  const key = createHash("sha256").update(encryptKey, "utf8").digest()
  const iv = Buffer.alloc(16, 7)
  const cipher = createCipheriv("aes-256-cbc", key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintextJson, "utf8"), cipher.final()])
  return Buffer.concat([iv, encrypted]).toString("base64")
}

function signFeishu(ts: string, nonce: string, encryptKey: string, rawBody: string): string {
  return createHash("sha256").update(`${ts}${nonce}${encryptKey}${rawBody}`).digest("hex")
}

function makeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    BETTER_AUTH_SECRET: SECRET,
    ENCRYPTION_KEY: SECRET,
    STRIPE_SECRET_KEY: "sk_test_redteam_r1",
    ALOOK_PAGE_ORIGIN: "https://alook.page",
    ALOOK_PAGE_SERVICE_KEY: "0123456789abcdef0123456789abcdef",
    WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ sent: 1 })) } as unknown as Fetcher,
    ...overrides,
  } as ApiEnv
}

describe("RedTeam R1 API security regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearPublicPricingCache()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
  })

  it("#1 rejects revoked sessions on /api/work/* despite valid cookie cache and sets private no-store + Vary: Cookie", async () => {
    const cookieHeader = `${makeCookie("tok_revoked")}; ${makeSignedSessionDataCookie("u1")}`
    mockGetSessionWithUserByToken.mockResolvedValueOnce(null)

    const revokedRes = await app.request(
      "https://alook.ai/api/work/usage",
      { headers: { Cookie: cookieHeader } },
      makeEnv(),
    )
    expect(revokedRes.status).toBe(401)
    expect(mockGetSessionWithUserByToken).toHaveBeenCalledTimes(1)
    expect(revokedRes.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(revokedRes.headers.get("Vary")).toContain("Cookie")

    mockGetSessionWithUserByToken.mockResolvedValueOnce({
      sessionId: "sess_live",
      userId: "u1",
      email: "u1@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockGetWorkThreadDailyUsage.mockResolvedValueOnce({ days: 30, totals: {}, daily: [] })
    const okRes = await app.request(
      "https://alook.ai/api/work/usage",
      { headers: { Cookie: makeCookie("tok_live") } },
      makeEnv(),
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(okRes.headers.get("Vary")).toContain("Cookie")
  })

  it("#2 blocks non-admin automation friend invite when server invitePolicy is admins_only", async () => {
    mockResolveServerByNameForMember.mockResolvedValueOnce([
      { id: "srv_1", name: "demo", discriminator: "0001" },
    ])
    mockGetFriendByHandle.mockResolvedValueOnce({
      id: "friend_1",
      name: "Bob",
      discriminator: "0002",
      isBot: false,
      ownerUserId: null,
    })
    mockGetMember.mockResolvedValueOnce({ id: "m_1", userId: "u_member", role: "member" })
    mockGetServer.mockResolvedValueOnce({
      id: "srv_1",
      ownerId: "u_owner",
      invitePolicy: "admins_only",
    })

    const res = await inviteAutomationFriend(
      new Request("https://alook.ai/api/community/automation/servers/demo%230001/invites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ friend: "Bob#0002" }),
      }),
      {
        env: makeEnv(),
        userId: "u_member",
        serverRef: "demo#0001",
        beforeCreate: async () => null,
      },
    )
    expect(res.status).toBe(403)
    expect(mockCreateInvite).not.toHaveBeenCalled()
  })

  it("#5 blocks Feishu plaintext downgrade, missing signature, stale timestamp, and secret-less save", async () => {
    const env = makeEnv()
    const encryptKey = "feishu-encrypt-secret-key"
    const outboundCredsEnc = await encryptOutboundImCreds(env, {
      platform: "feishu",
      appId: "cli_123",
      appSecret: "app_sec",
      verificationToken: "vt_123",
      encryptKey,
    })
    const webhook: StoredBotWebhook = {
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
    mockGetBotWebhookByTokenHash.mockResolvedValue(webhook)
    const token = "bwh_1234567890abcdef1234567890abcdef"

    // 1. Plaintext downgrade rejected when encryptKey is configured
    const downgradeRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        body: JSON.stringify({ type: "url_verification", token: "vt_123", challenge: "c1" }),
      }),
      env,
      token,
    )
    expect(downgradeRes.status).toBe(401)

    const encryptedVerifyPayload = JSON.stringify({
      encrypt: encryptFeishuBody(
        encryptKey,
        JSON.stringify({ type: "url_verification", token: "vt_123", challenge: "ok-challenge" }),
      ),
    })

    // 2a. Encrypted url_verification without x-lark-signature succeeds (real Feishu/Lark behavior)
    const unsignedVerifyRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        body: encryptedVerifyPayload,
      }),
      env,
      token,
    )
    expect(unsignedVerifyRes.status).toBe(200)
    await expect(unsignedVerifyRes.json()).resolves.toEqual({ challenge: "ok-challenge" })

    // 2b. Encrypted non-url_verification event without x-lark-signature MUST be rejected (401)
    const encryptedEventPayload = JSON.stringify({
      encrypt: encryptFeishuBody(
        encryptKey,
        JSON.stringify({
          schema: "2.0",
          header: { token: "vt_123", event_type: "im.message.receive_v1", event_id: "ev_1" },
          event: { message: { message_type: "text", content: '{"text":"hi"}' } },
        }),
      ),
    })
    const noSigEventRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        body: encryptedEventPayload,
      }),
      env,
      token,
    )
    expect(noSigEventRes.status).toBe(401)

    // 3. Stale (>300s) timestamp rejected in verifyFeishuSignature & ingest
    const staleTs = String(Math.floor(Date.now() / 1000) - 600)
    const staleSig = signFeishu(staleTs, "nonce-1", encryptKey, encryptedVerifyPayload)
    await expect(
      verifyFeishuSignature(staleTs, "nonce-1", encryptKey, encryptedVerifyPayload, staleSig),
    ).resolves.toBe(false)
    const staleRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        headers: {
          "x-lark-request-timestamp": staleTs,
          "x-lark-request-nonce": "nonce-1",
          "x-lark-signature": staleSig,
        },
        body: encryptedVerifyPayload,
      }),
      env,
      token,
    )
    expect(staleRes.status).toBe(401)

    // 4. Fresh signed encrypted payload succeeds
    const freshTs = String(Math.floor(Date.now() / 1000))
    const freshSig = signFeishu(freshTs, "nonce-2", encryptKey, encryptedVerifyPayload)
    const okRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        headers: {
          "x-lark-request-timestamp": freshTs,
          "x-lark-request-nonce": "nonce-2",
          "x-lark-signature": freshSig,
        },
        body: encryptedVerifyPayload,
      }),
      env,
      token,
    )
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({ challenge: "ok-challenge" })

    // 5. Creating/updating Feishu trigger with neither encryptKey nor verificationToken rejected (400)
    const createNoSecret = await executeCreateBotWebhook(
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
      } as never,
    )
    expect(createNoSecret).toMatchObject({ ok: false, status: 400 })

    mockGetBotWebhookById.mockResolvedValueOnce(webhook)
    const updateClearedSecrets = await executeUpdateBotWebhook(
      env,
      {} as never,
      { url: "https://alook.ai/api/community/bots/bot_1/webhooks/wh_fs_1" },
      "u_owner",
      { id: "bot_1", machineId: null },
      "wh_fs_1",
      { feishuEncryptKey: "", feishuVerificationToken: "" },
    )
    expect(updateClearedSecrets).toMatchObject({ ok: false, status: 400 })
  })

  it("#6 caches GET /api/pricing with singleflight dedupe, public SWR headers, and per-IP miss rate limit", async () => {
    mockGetDefaultPlanOffer.mockResolvedValue({
      plan: { id: "free", displayName: "Free" },
      botLimit: 2,
      machineLimit: 1,
    })
    mockListPrices.mockResolvedValue([
      { priceId: "price_pro", planId: "pro", displayName: "Pro", botLimit: 10, machineLimit: 5 },
    ])
    const retrieve = vi.fn(async () => ({
      id: "price_pro",
      active: true,
      livemode: false,
      type: "recurring",
      unit_amount: 1900,
      currency: "usd",
      recurring: { interval: "month", interval_count: 1 },
      product: { id: "prod_pro", active: true, deleted: false },
    }))
    const fakeStripe = { prices: { retrieve } } as unknown as Stripe
    const env = makeEnv()

    // Singleflight dedupe across concurrent cache misses
    const [r1, r2] = await Promise.all([
      getPublicPricing({} as never, () => fakeStripe, env),
      getPublicPricing({} as never, () => fakeStripe, env),
    ])
    expect(r1).toEqual(r2)
    expect(retrieve).toHaveBeenCalledTimes(1)

    // Subsequent HTTP hit served from 60s cache with public SWR Cache-Control (0 extra Stripe or rate-limit calls)
    const hitRes = await app.request(
      "https://alook.ai/api/pricing",
      { headers: { "cf-connecting-ip": "203.0.113.10" } },
      env,
    )
    expect(hitRes.status).toBe(200)
    expect(hitRes.headers.get("Cache-Control")).toBe("public, max-age=60, stale-while-revalidate=300")
    expect(mockCheckRateLimit).not.toHaveBeenCalled()

    // Cache miss invokes per-IP billing:publicPricing rate limit and fails closed 429 + no-store
    clearPublicPricingCache()
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })
    const limitedRes = await app.request(
      "https://alook.ai/api/pricing",
      { headers: { "cf-connecting-ip": "203.0.113.99" } },
      env,
    )
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("Retry-After")).toBe("42")
    expect(limitedRes.headers.get("Cache-Control")).toBe("no-store, max-age=0")
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      env,
      "billing:publicPricing",
      expect.stringMatching(/^[0-9a-f]{32}$/),
    )
  })

  it("#8 routes public-share, public-pages, and account-deletion OTP to isolated rate-limit scopes", async () => {
    const env = makeEnv()
    const tokenA = "A".repeat(43)
    const tokenB = "B".repeat(43)
    const tokenC = "C".repeat(43)
    mockGetPageByPublicShareToken.mockResolvedValue(null)

    const ipA = { "cf-connecting-ip": "198.51.100.10" }
    const ipB = { "cf-connecting-ip": "198.51.100.20" }

    await app.request(`https://alook.page/p/${tokenA}`, { headers: ipA }, env)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      env,
      "community:publicPageOpen",
      expect.stringMatching(/^public-ip:[0-9a-f]{64}$/),
    )
    const ipAKeyFromShareA = mockCheckRateLimit.mock.calls[0]?.[2]

    mockCheckRateLimit.mockClear()
    await app.request(`https://alook.page/p/${tokenB}`, { headers: ipA }, env)
    await app.request(`https://alook.page/p/${tokenC}/assets/img.png`, { headers: ipA }, env)
    await app.request(
      `https://alook.ai/api/public/pages/${tokenB}/viewer-token`,
      { method: "POST", headers: ipA },
      env,
    )
    const ipAKeys = mockCheckRateLimit.mock.calls.map((call) => call[2])
    expect(ipAKeys).toEqual([ipAKeyFromShareA, ipAKeyFromShareA, ipAKeyFromShareA])

    mockCheckRateLimit.mockClear()
    await app.request(`https://alook.page/p/${tokenA}`, { headers: ipB }, env)
    const ipBKey = mockCheckRateLimit.mock.calls[0]?.[2]
    expect(ipBKey).toMatch(/^public-ip:[0-9a-f]{64}$/)
    expect(ipBKey).not.toBe(ipAKeyFromShareA)

    mockCheckRateLimit.mockClear()
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 30 })
    const deletion = await sendDeletionCode({} as never, env, {
      userId: "u1",
      email: "user@example.test",
    })
    expect(deletion).toEqual({ kind: "rate_limited", retryAfter: 30 })
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      env,
      "auth:accountDeletionOtp",
      "user@example.test",
      expect.objectContaining({ max: 5, windowMs: 60_000 }),
    )
  })
})
