import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeMockDbServices, mockSharedDbQueries } from "./route-test-helpers"
import type { ApiEnv } from "../types"

const mockGetBillingSummary = vi.fn()
const mockCreateCheckout = vi.fn()
const mockCreatePortal = vi.fn()
const mockCancelScheduledChange = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())

vi.mock("../services/billing/service", () => ({
  getBillingSummary: (...args: unknown[]) => mockGetBillingSummary(...args),
  createCheckout: (...args: unknown[]) => mockCreateCheckout(...args),
  createPortal: (...args: unknown[]) => mockCreatePortal(...args),
  cancelScheduledChange: (...args: unknown[]) => mockCancelScheduledChange(...args),
}))

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  billing: {
    recordAnalyticsConsent: vi.fn(),
    recordWebhookEvent: vi.fn(),
    getBilling: vi.fn(),
    getEffectivePlan: vi.fn(),
    getDefaultPlan: vi.fn(),
    applyBillingPlan: vi.fn(),
    listPrices: vi.fn(),
  },
  communityMember: {
    getCoMemberUserIds: vi.fn(),
    getVisibleBotCoMemberUserIds: vi.fn(),
    listServerIdsForUsers: vi.fn(),
    listMemberUserIds: vi.fn(),
  },
  communityFriendship: {
    getFriendUserIds: vi.fn(),
    listDirectPresencePeersForUsers: vi.fn(),
  },
  communityDm: {
    listDmPeerUserIds: vi.fn(),
    listGroupDmPeerUserIds: vi.fn(),
  },
  communityMachine: {
    clearBotActivityPresetOnDeactivate: vi.fn(),
    clearBotActivityPresetsOnDisconnect: vi.fn(),
    getMachineByIdForUser: vi.fn(),
    listMachinesByUser: vi.fn(),
  },
  communityBot: {
    getBotOwnedBy: vi.fn(),
    listBotChannelFollowTargets: vi.fn(),
    listBotsBoundToMachine: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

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
    q.session.getSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u1",
      email: "u1@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    q.user.getUserInternal.mockResolvedValue({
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
    q.billing.recordAnalyticsConsent.mockResolvedValue({ decision: "granted", revision: 3 })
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

    q.billing.recordWebhookEvent.mockResolvedValue(true)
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

  it(
    "runs canonical status/runtime/follow/ScopeRoom cleanup on downgrade deactivation and disconnect",
    async () => {
    const wsCalls: Array<{ url: string; body: Record<string, unknown> | null }> = []
    const wsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null
      wsCalls.push({ url, body })
      return Response.json({ ok: true, sent: 1 })
    })
    const reconcileEnv = { ...env, WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher } as ApiEnv

    // 1. Bot deactivation (including hide_my_bots=1 server via ScopeRoom)
    q.billing.getBilling.mockResolvedValueOnce({
      userId: "u_owner",
      customerId: null,
      subscriptionId: null,
      subscription: null,
      checkoutAttempt: null,
    })
    q.billing.getEffectivePlan.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      isFounder: false,
    })
    q.user.getUserInternal.mockResolvedValueOnce({ id: "u_owner", deletedAt: null, isBot: false })
    q.billing.listPrices.mockResolvedValueOnce([])
    q.billing.getDefaultPlan.mockResolvedValueOnce({ id: "free", displayName: "Free" })
    q.billing.applyBillingPlan.mockResolvedValueOnce({
      applied: true,
      deactivatedBotIds: ["bot_hidden"],
      disconnectedMachines: [{ machineId: "mach_1", userId: "u_owner", doName: "machine:mach_1" }],
    })
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: "bot_hidden",
      name: "StealthBot",
      discriminator: "1234",
      image: null,
      avatarVersion: 1,
      ownerUserId: "u_owner",
      isActive: false,
      machineId: "mach_host",
    })
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockResolvedValueOnce([
      { botUserId: "bot_hidden", statusEmoji: null, statusText: null },
    ])
    q.communityMachine.listMachinesByUser.mockResolvedValueOnce([])
    q.communityBot.listBotChannelFollowTargets.mockResolvedValueOnce([
      { channelId: "ch_1", serverId: "srv_hidden" },
    ])
    q.communityMember.getCoMemberUserIds.mockResolvedValue(["u_hidden_member"])
    q.communityMember.listMemberUserIds.mockResolvedValue(["u_hidden_member"])
    q.communityMember.getVisibleBotCoMemberUserIds.mockResolvedValueOnce([])
    q.communityFriendship.getFriendUserIds.mockResolvedValueOnce(["u_friend"])
    q.communityDm.listDmPeerUserIds.mockResolvedValueOnce([])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValueOnce(["u_gdm_peer"])
    q.communityFriendship.listDirectPresencePeersForUsers
      .mockResolvedValueOnce(
        new Map([
          [
            "bot_hidden",
            {
              friendIds: ["u_friend"],
              dmPeerIds: [],
              groupDmPeerIds: ["u_gdm_peer"],
              allPeerIds: ["u_friend", "u_gdm_peer"],
            },
          ],
        ]),
      )
      .mockResolvedValueOnce(
        new Map([
          [
            "bot_m1",
            {
              friendIds: ["u_friend"],
              dmPeerIds: [],
              groupDmPeerIds: ["u_gdm_peer"],
              allPeerIds: ["u_friend", "u_gdm_peer"],
            },
          ],
        ]),
      )
    q.communityMember.listServerIdsForUsers
      .mockResolvedValueOnce(new Map([["bot_hidden", ["srv_hidden"]]]))
      .mockResolvedValueOnce(new Map([["bot_m1", ["srv_hidden"]]]))

    // 2. Disconnected machine cleanup mocks
    q.communityMachine.getMachineByIdForUser.mockResolvedValue({
      id: "mach_1",
      status: "offline",
      lastSeenAt: "2026-12-28T00:00:00.000Z",
    })
    q.communityMachine.clearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
      { botUserId: "bot_m1", statusEmoji: null, statusText: null },
    ])
    q.communityBot.listBotsBoundToMachine.mockResolvedValueOnce([{ id: "bot_m1" }])
    q.communityMember.getVisibleBotCoMemberUserIds.mockResolvedValueOnce([])
    q.communityFriendship.getFriendUserIds.mockResolvedValueOnce(["u_friend"])
    q.communityDm.listDmPeerUserIds.mockResolvedValueOnce([])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValueOnce(["u_gdm_peer"])

    expect(await reconcileBilling({} as never, {} as never, reconcileEnv, "u_owner")).toBe("applied")

    expect(q.communityMachine.clearBotActivityPresetOnDeactivate).toHaveBeenCalledWith(
      expect.anything(),
      "bot_hidden",
    )
    expect(q.communityMachine.clearBotActivityPresetsOnDisconnect).toHaveBeenCalledWith(
      expect.anything(),
      "mach_1",
    )
    expect(q.communityMember.getCoMemberUserIds).not.toHaveBeenCalled()
    expect(q.communityMember.listMemberUserIds).not.toHaveBeenCalled()
    expect(q.communityDm.listGroupDmPeerUserIds).not.toHaveBeenCalled()

    // Deactivated bot: ScopeRoom offline presence + BOT_RUNTIME_UPDATE + BOT_FOLLOW_UPDATE + STATUS_UPDATE
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining("/presence/room-change"),
        body: { serverIds: ["srv_hidden"], userId: "bot_hidden", online: false },
      }),
    )
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        body: expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [],
          removedBotIds: ["bot_hidden"],
        }),
      }),
    )
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining("/broadcast/community/user/u:u_owner"),
        body: expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: "ch_1",
          serverId: "srv_hidden",
          botId: "bot_hidden",
          state: "unfollowed",
        }),
      }),
    )
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        body: expect.objectContaining({
          message: expect.objectContaining({
            type: WS_EVENTS.STATUS_UPDATE,
            userId: "bot_hidden",
            statusEmoji: null,
            statusText: null,
          }),
        }),
      }),
    )

    // Disconnected machine: offline_machine runtime + MACHINE_STATUS + STATUS_UPDATE + ScopeRoom offline
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining("/presence/owned-bot-runtime"),
        body: { ownerUserId: "u_owner", mutation: { op: "offline_machine", machineId: "mach_1" } },
      }),
    )
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        body: expect.objectContaining({
          type: WS_EVENTS.MACHINE_STATUS,
          machineId: "mach_1",
          status: "offline",
        }),
      }),
    )
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        body: expect.objectContaining({
          message: expect.objectContaining({
            type: WS_EVENTS.STATUS_UPDATE,
            userId: "bot_m1",
            statusEmoji: null,
            statusText: null,
          }),
        }),
      }),
    )
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining("/presence/room-change"),
        body: { serverIds: ["srv_hidden"], userId: "bot_m1", online: false },
      }),
    )

    // Hide My Bots negative isolation: non-friend Group DM peer receives PRESENCE_UPDATE(false),
    // and neither hidden-server co-member nor non-friend Group DM peer receives STATUS/FOLLOW/RUNTIME.
    const presenceTargets = wsCalls
      .filter((c) => (c.body?.message as { type?: string } | undefined)?.type === WS_EVENTS.PRESENCE_UPDATE)
      .flatMap((c) => (c.body?.userIds as string[] | undefined) ?? [])
    expect(presenceTargets).toContain("u_gdm_peer")
    const leakedEvents = wsCalls.filter((c) => {
      const msgType =
        (c.body?.message as { type?: string } | undefined)?.type ?? (c.body?.type as string | undefined)
      if (
        msgType !== WS_EVENTS.STATUS_UPDATE
        && msgType !== WS_EVENTS.BOT_FOLLOW_UPDATE
        && msgType !== WS_EVENTS.BOT_RUNTIME_UPDATE
      ) {
        return false
      }
      const recipients = (c.body?.userIds as string[] | undefined) ?? []
      return (
        recipients.includes("u_hidden_member")
        || recipients.includes("u_gdm_peer")
        || c.url.includes("u_hidden_member")
        || c.url.includes("u_gdm_peer")
      )
    })
    expect(leakedEvents).toEqual([])

    // Preset clear throwing or returning empty must NOT abort downstream runtime/presence/follow cleanup
    wsCalls.length = 0
    q.billing.getBilling.mockResolvedValueOnce({
      userId: "u_owner",
      customerId: null,
      subscriptionId: null,
      subscription: null,
      checkoutAttempt: null,
    })
    q.billing.getEffectivePlan.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      isFounder: false,
    })
    q.user.getUserInternal.mockResolvedValueOnce({ id: "u_owner", deletedAt: null, isBot: false })
    q.billing.listPrices.mockResolvedValueOnce([])
    q.billing.getDefaultPlan.mockResolvedValueOnce({ id: "free", displayName: "Free" })
    q.billing.applyBillingPlan.mockResolvedValueOnce({
      applied: true,
      deactivatedBotIds: ["bot_idle"],
      disconnectedMachines: [{ machineId: "mach_err", userId: "u_owner", doName: null }],
    })
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: "bot_idle",
      name: "IdleBot",
      discriminator: "0002",
      image: null,
      avatarVersion: 1,
      ownerUserId: "u_owner",
      isActive: false,
      machineId: null,
    })
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockRejectedValueOnce(new Error("d1 transient"))
    q.communityMachine.listMachinesByUser.mockResolvedValueOnce([])
    q.communityBot.listBotChannelFollowTargets.mockResolvedValueOnce([])
    q.communityFriendship.listDirectPresencePeersForUsers
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map())
    q.communityMember.listServerIdsForUsers
      .mockResolvedValueOnce(new Map([["bot_idle", ["srv_hidden"]]]))
      .mockResolvedValueOnce(new Map())
    q.communityMachine.getMachineByIdForUser.mockResolvedValue({
      id: "mach_err",
      status: "offline",
      lastSeenAt: "2026-12-28T00:00:00.000Z",
    })
    q.communityMachine.clearBotActivityPresetsOnDisconnect.mockRejectedValueOnce(new Error("d1 transient"))
    q.communityBot.listBotsBoundToMachine.mockResolvedValueOnce([])

    expect(await reconcileBilling({} as never, {} as never, reconcileEnv, "u_owner")).toBe("applied")
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        body: expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          removedBotIds: ["bot_idle"],
        }),
      }),
    )
    expect(wsCalls).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining("/presence/owned-bot-runtime"),
        body: { ownerUserId: "u_owner", mutation: { op: "offline_machine", machineId: "mach_err" } },
      }),
    )
    expect(
      wsCalls.filter(
        (c) => (c.body?.message as { type?: string } | undefined)?.type === WS_EVENTS.STATUS_UPDATE,
      ),
    ).toEqual([])

    // Race guards: bot re-activated or machine reconnected mid-flight skips stale offline fanout
    wsCalls.length = 0
    q.billing.getBilling.mockResolvedValueOnce({
      userId: "u_owner",
      customerId: null,
      subscriptionId: null,
      subscription: null,
      checkoutAttempt: null,
    })
    q.billing.getEffectivePlan.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      isFounder: false,
    })
    q.user.getUserInternal.mockResolvedValueOnce({ id: "u_owner", deletedAt: null, isBot: false })
    q.billing.listPrices.mockResolvedValueOnce([])
    q.billing.getDefaultPlan.mockResolvedValueOnce({ id: "free", displayName: "Free" })
    q.billing.applyBillingPlan.mockResolvedValueOnce({
      applied: true,
      deactivatedBotIds: ["bot_reactivated"],
      disconnectedMachines: [{ machineId: "mach_reconnected", userId: "u_owner", doName: null }],
    })
    q.communityBot.getBotOwnedBy
      .mockResolvedValueOnce({
        id: "bot_reactivated",
        name: "B",
        discriminator: "0001",
        image: null,
        avatarVersion: 1,
        ownerUserId: "u_owner",
        isActive: false,
        machineId: null,
      })
      .mockResolvedValueOnce({
        id: "bot_reactivated",
        name: "B",
        discriminator: "0001",
        image: null,
        avatarVersion: 1,
        ownerUserId: "u_owner",
        isActive: true,
        machineId: null,
      })
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockResolvedValueOnce([])
    q.communityMachine.listMachinesByUser.mockResolvedValueOnce([])
    q.communityMachine.getMachineByIdForUser
      .mockResolvedValueOnce({ id: "mach_reconnected", status: "offline", lastSeenAt: null })
      .mockResolvedValueOnce({ id: "mach_reconnected", status: "online", lastSeenAt: null })
    q.communityMachine.clearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([])
    q.communityBot.listBotsBoundToMachine.mockResolvedValueOnce([])

    expect(await reconcileBilling({} as never, {} as never, reconcileEnv, "u_owner")).toBe("applied")
    expect(wsCalls).toEqual([])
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
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "checkout.start", "u1", "error", "already_subscribed"]),
    }))
  })
})
