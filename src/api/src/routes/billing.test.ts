import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockGetUserInternal = vi.fn()
const mockRecordAnalyticsConsent = vi.fn()
const mockGetBillingSummary = vi.fn()
const mockCreateCheckout = vi.fn()
const mockCreatePortal = vi.fn()
const mockCancelScheduledChange = vi.fn()
const mockRecordWebhookEvent = vi.fn()
const mockGetCoMemberUserIds = vi.fn()
const mockGetVisibleBotCoMemberUserIds = vi.fn()
const mockGetFriendUserIds = vi.fn()
const mockListDmPeerUserIds = vi.fn()
const mockListGroupDmPeerUserIds = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetBilling = vi.fn()
const mockGetEffectivePlan = vi.fn()
const mockGetDefaultPlan = vi.fn()
const mockApplyBillingPlan = vi.fn()
const mockListPrices = vi.fn()

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../services/billing/service", () => ({
  getBillingSummary: (...args: unknown[]) => mockGetBillingSummary(...args),
  createCheckout: (...args: unknown[]) => mockCreateCheckout(...args),
  createPortal: (...args: unknown[]) => mockCreatePortal(...args),
  cancelScheduledChange: (...args: unknown[]) => mockCancelScheduledChange(...args),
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
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      billing: {
        ...actual.queries.billing,
        recordAnalyticsConsent: (...args: unknown[]) => mockRecordAnalyticsConsent(...args),
        recordWebhookEvent: (...args: unknown[]) => mockRecordWebhookEvent(...args),
        getBilling: (...args: unknown[]) => mockGetBilling(...args),
        getEffectivePlan: (...args: unknown[]) => mockGetEffectivePlan(...args),
        getDefaultPlan: (...args: unknown[]) => mockGetDefaultPlan(...args),
        applyBillingPlan: (...args: unknown[]) => mockApplyBillingPlan(...args),
        listPrices: (...args: unknown[]) => mockListPrices(...args),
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
    },
  }
})

import { app } from "../app"
import { reconcileBilling } from "../services/billing/reconcile"
import {
  API_ANALYTICS_CONSENT_PROOF_COOKIE,
  createAnalyticsConsentProof,
} from "../services/analytics-consent"

const SECRET = "billing-test-secret"
const STRIPE_WEBHOOK_SECRET = "whsec_test_billing_secret"

function humanCookie(token = "tok_bill"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeStripeSignature(rawBody: string, secret: string, ts = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac("sha256", secret).update(`${ts}.${rawBody}`, "utf8").digest("hex")
  return `t=${ts},v1=${sig}`
}

const env = {
  DB: {} as D1Database,
  BETTER_AUTH_SECRET: SECRET,
  BETTER_AUTH_URL: "https://alook.ai",
  STRIPE_SECRET_KEY: "sk_test_1234567890",
  STRIPE_WEBHOOK_SECRET,
} as ApiEnv

const validSummary = {
  plan: { id: "free", displayName: "Free" },
  isFounder: false,
  offers: [],
  subscription: null,
}

describe("billing and stripe/webhook routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u1",
      email: "u1@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockGetUserInternal.mockResolvedValue({
      id: "u1",
      isBot: false,
      deletedAt: null,
    })
  })

  it("serves GET /api/community/billing for cookie humans and rejects Authorization header", async () => {
    const rejected = await app.request(
      "https://alook.ai/api/community/billing",
      {
        headers: {
          Cookie: humanCookie(),
          Authorization: "Bearer something",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
    )
    expect(rejected.status).toBe(401)

    mockGetBillingSummary.mockResolvedValue(validSummary)
    const okRes = await app.request(
      "https://alook.ai/api/community/billing",
      {
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
    )
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual(validSummary)
  })

  it("enforces same-origin cookieHumanAuth before body parsing on checkout, portal, and cancel-change", async () => {
    const crossOrigin = await app.request(
      "https://alook.ai/api/community/billing/checkout",
      {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: "{bad-json",
      },
      env,
    )
    expect(crossOrigin.status).toBe(403)
    await expect(crossOrigin.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "not_allowed",
        message: "FORBIDDEN",
        retryable: false,
      },
    })

    const proof = await createAnalyticsConsentProof("granted", SECRET)
    mockRecordAnalyticsConsent.mockResolvedValue({ decision: "granted", revision: 3 })
    mockCreateCheckout.mockResolvedValue({ url: "https://checkout.stripe.com/c/pay/cs_test" })

    const checkoutRes = await app.request(
      "https://alook.ai/api/community/billing/checkout",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: `${humanCookie()}; ${API_ANALYTICS_CONSENT_PROOF_COOKIE}=${encodeURIComponent(proof)}; _ga=GA1.1.123456.789012; _ga_STBCL8F4ZY=GS2.1.s987654321$o1`,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ priceId: "price_pro_monthly" }),
      },
      env,
    )
    expect(checkoutRes.status).toBe(200)
    await expect(checkoutRes.json()).resolves.toEqual({ url: "https://checkout.stripe.com/c/pay/cs_test" })
    expect(mockCreateCheckout).toHaveBeenCalledWith(
      { kind: "primary-db" },
      expect.anything(),
      env,
      "u1",
      "u1@example.test",
      "price_pro_monthly",
      undefined,
      { clientId: "123456.789012", sessionId: "987654321", consentRevision: 3 },
      undefined,
    )

    mockCreatePortal.mockResolvedValue({ url: "https://billing.stripe.com/p/session/bps_test" })
    const portalRes = await app.request(
      "https://alook.ai/api/community/billing/portal",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
    )
    expect(portalRes.status).toBe(200)
    await expect(portalRes.json()).resolves.toEqual({ url: "https://billing.stripe.com/p/session/bps_test" })

    mockCancelScheduledChange.mockResolvedValue(validSummary)
    const cancelRes = await app.request(
      "https://alook.ai/api/community/billing/cancel-change",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
    )
    expect(cancelRes.status).toBe(200)
    await expect(cancelRes.json()).resolves.toEqual(validSummary)
  })

  it("verifies raw UTF-8 body Stripe HMAC-SHA256 signature on POST /api/stripe/webhook", async () => {
    const rawBody = JSON.stringify({
      id: "evt_unicode_test",
      object: "event",
      api_version: "2026-08-26.dahlia",
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      type: "customer.created",
      data: { object: { id: "cus_test", name: "UTF-8 — café 🚀" } },
    })

    const badSigRes = await app.request(
      "https://alook.ai/api/stripe/webhook",
      {
        method: "POST",
        headers: { "stripe-signature": "t=123,v1=deadbeef" },
        body: rawBody,
      },
      env,
    )
    expect(badSigRes.status).toBe(400)
    await expect(badSigRes.json()).resolves.toEqual({ error: "BILLING_SIGNATURE_INVALID" })

    mockRecordWebhookEvent.mockResolvedValue(true)
    const goodSigRes = await app.request(
      "https://alook.ai/api/stripe/webhook",
      {
        method: "POST",
        headers: { "stripe-signature": makeStripeSignature(rawBody, STRIPE_WEBHOOK_SECRET) },
        body: rawBody,
      },
      env,
    )
    expect(goodSigRes.status).toBe(200)
    await expect(goodSigRes.json()).resolves.toEqual({ received: true })
  })

  it("uses getVisibleBotCoMemberUserIds (never getCoMemberUserIds) when billing downgrade deactivates a bot", async () => {
    const reconcileEnv = { ...env, WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ ok: true })) } as unknown as Fetcher } as ApiEnv
    mockGetBilling.mockResolvedValueOnce({ userId: "u_owner", customerId: null, subscriptionId: null, subscription: null, checkoutAttempt: null })
    mockGetEffectivePlan.mockResolvedValueOnce({ plan: { id: "pro", displayName: "Pro" }, isFounder: false })
    mockGetUserInternal.mockResolvedValueOnce({ id: "u_owner", deletedAt: null, isBot: false })
    mockListPrices.mockResolvedValueOnce([])
    mockGetDefaultPlan.mockResolvedValueOnce({ id: "free", displayName: "Free" })
    mockApplyBillingPlan.mockResolvedValueOnce({ applied: true, deactivatedBotIds: ["bot_hidden"], disconnectedMachines: [] })
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot_hidden", isActive: false, machineId: null })
    mockGetVisibleBotCoMemberUserIds.mockResolvedValueOnce(["u_allowed_member"])
    mockGetFriendUserIds.mockResolvedValueOnce([])
    mockListDmPeerUserIds.mockResolvedValueOnce([])
    mockListGroupDmPeerUserIds.mockResolvedValueOnce([])

    expect(await reconcileBilling({} as never, {} as never, reconcileEnv, "u_owner")).toBe("applied")
    expect(mockGetVisibleBotCoMemberUserIds).toHaveBeenCalledWith(expect.anything(), "bot_hidden")
    expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
  })

  it("emits checkout.start WAE operation event on success and sanitized failure", async () => {
    const writeDataPoint = vi.fn()
    const analyticsEnv = { ...env, ANALYTICS: { writeDataPoint } } as unknown as ApiEnv
    mockCreateCheckout.mockResolvedValueOnce({ url: "https://checkout.stripe.com/c/pay/cs_ok" })
    const okRes = await app.request(
      "https://alook.ai/api/community/billing/checkout",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ priceId: "price_pro_monthly" }),
      },
      analyticsEnv,
    )
    expect(okRes.status).toBe(200)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      indexes: ["operation:checkout.start:api"],
      blobs: expect.arrayContaining(["operation", "checkout.start", "u1", "ok"]),
    }))

    const { ApiBillingError } = await import("../services/billing/client")
    mockCreateCheckout.mockRejectedValueOnce(new ApiBillingError("ALREADY_SUBSCRIBED", 409))
    const errRes = await app.request(
      "https://alook.ai/api/community/billing/checkout",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ priceId: "price_pro_monthly" }),
      },
      analyticsEnv,
    )
    expect(errRes.status).toBe(409)
    expect(writeDataPoint).toHaveBeenLastCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "checkout.start", "u1", "error", "already_subscribed"]),
    }))
  })
})
