import { beforeEach, describe, expect, it, vi } from "vitest"
import type Stripe from "stripe"
import type { ApiEnv } from "../../types"

const mocked = vi.hoisted(() => ({
  getEffectivePlan: vi.fn(),
  getUserInternal: vi.fn(),
  listPrices: vi.fn(),
  ensureBilling: vi.fn(),
  getBilling: vi.fn(),
  updateBilling: vi.fn(),
  currentSubscription: vi.fn(),
  reconcileBilling: vi.fn(),
}))

vi.mock("@alook/shared/db", () => ({
  queries: {
    billing: {
      getEffectivePlan: mocked.getEffectivePlan,
      listPrices: mocked.listPrices,
      ensureBilling: mocked.ensureBilling,
      getBilling: mocked.getBilling,
      updateBilling: mocked.updateBilling,
    },
    user: {
      getUserInternal: mocked.getUserInternal,
    },
  },
}))

vi.mock("./reconcile", () => ({
  currentSubscription: mocked.currentSubscription,
  reconcileBilling: mocked.reconcileBilling,
}))

import { billingOrigin } from "./client"
import { createCheckout, createPortal } from "./service"

const env = {
  STRIPE_SECRET_KEY: "sk_test_1234567890",
  STRIPE_RETURN_ORIGIN: "https://alook.ai",
  STRIPE_PORTAL_CONFIGURATION_ID: "bpc_1",
  BETTER_AUTH_URL: "https://alook.ai",
} as unknown as ApiEnv

const db = {} as never

function makeStripeStub(overrides?: Partial<Stripe>) {
  return {
    prices: {
      retrieve: vi.fn(async (id: string) => ({
        id,
        active: true,
        type: "recurring",
        recurring: { interval: "month", interval_count: 1 },
        unit_amount: 1000,
        currency: "usd",
        livemode: false,
        product: { id: "prod_1", active: true, deleted: false },
      })),
    },
    checkout: {
      sessions: {
        retrieve: vi.fn(),
        list: vi.fn(() => (async function* () {})()),
        expire: vi.fn(),
        create: vi.fn(),
      },
    },
    ...overrides,
  } as unknown as Stripe
}

describe("billing service canonical lower_snake_case 4xx error codes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocked.getEffectivePlan.mockResolvedValue({ plan: { id: "free" }, isFounder: false })
    mocked.getUserInternal.mockResolvedValue({ id: "u1", isBot: false, deletedAt: null })
    mocked.listPrices.mockResolvedValue([
      {
        priceId: "price_pro",
        planId: "pro",
        displayName: "Pro",
        botLimit: 5,
        machineLimit: 3,
        portalConfigurationId: "bpc_1",
      },
    ])
    mocked.currentSubscription.mockResolvedValue(null)
    mocked.reconcileBilling.mockResolvedValue("noop")
  })

  it("validates billingOrigin protocol and emits lower_snake_case codes on 4xx checkout/portal errors", async () => {
    expect(() => billingOrigin({ STRIPE_RETURN_ORIGIN: "http://evil.example" })).toThrow("billing_unavailable")

    const stripe = makeStripeStub()
    mocked.getEffectivePlan.mockResolvedValueOnce({ plan: { id: "pro" }, isFounder: true })
    await expect(
      createCheckout(db, stripe, env, "u1", "a@b.test", "price_pro", false),
    ).rejects.toMatchObject({ code: "billing_founder_protected", status: 403 })

    mocked.getUserInternal.mockResolvedValueOnce(null)
    await expect(
      createCheckout(db, stripe, env, "u1", "a@b.test", "price_pro", false),
    ).rejects.toMatchObject({ code: "unauthorized", status: 401 })

    await expect(
      createCheckout(db, stripe, env, "u1", "a@b.test", "price_missing", false),
    ).rejects.toMatchObject({ code: "billing_price_unavailable", status: 400 })

    mocked.ensureBilling.mockResolvedValueOnce(null)
    await expect(
      createCheckout(db, stripe, env, "u1", "a@b.test", "price_pro", false),
    ).rejects.toMatchObject({ code: "billing_founder_protected", status: 403 })

    mocked.ensureBilling.mockResolvedValueOnce({
      userId: "u1",
      customerId: "cus_1",
      checkoutAttempt: null,
    })
    mocked.currentSubscription.mockResolvedValueOnce({ id: "sub_1", status: "active" })
    await expect(
      createCheckout(db, stripe, env, "u1", "a@b.test", "price_pro", false),
    ).rejects.toMatchObject({ code: "billing_subscription_exists", status: 409 })

    const nowSec = Math.floor(Date.now() / 1000)
    mocked.ensureBilling.mockResolvedValueOnce({
      userId: "u1",
      customerId: "cus_1",
      checkoutAttempt: { id: "att_1", priceId: "price_pro", sessionId: "cs_done", startedAt: nowSec },
    })
    vi.mocked(stripe.checkout.sessions.retrieve).mockResolvedValueOnce({
      id: "cs_done",
      status: "complete",
      customer: "cus_1",
      livemode: false,
      metadata: { alook_attempt_id: "att_1" },
    } as never)
    await expect(
      createCheckout(db, stripe, env, "u1", "a@b.test", "price_pro", false),
    ).rejects.toMatchObject({ code: "billing_subscription_exists", status: 409 })

    mocked.ensureBilling.mockResolvedValueOnce({
      userId: "u1",
      customerId: "cus_1",
      checkoutAttempt: { id: "att_2", priceId: "price_other", sessionId: null, startedAt: nowSec },
    })
    await expect(
      createCheckout(db, stripe, env, "u1", "a@b.test", "price_pro", false),
    ).rejects.toMatchObject({ code: "billing_checkout_in_progress", status: 409 })

    mocked.ensureBilling.mockResolvedValueOnce({
      userId: "u1",
      customerId: "cus_1",
      checkoutAttempt: { id: "att_3", priceId: "price_other", sessionId: "cs_open", startedAt: nowSec },
    })
    vi.mocked(stripe.checkout.sessions.retrieve).mockResolvedValueOnce({
      id: "cs_open",
      status: "open",
      customer: "cus_1",
      livemode: false,
      metadata: { alook_attempt_id: "att_3" },
    } as never)
    vi.mocked(stripe.checkout.sessions.expire).mockResolvedValueOnce({
      id: "cs_open",
      status: "complete",
      customer: "cus_1",
      livemode: false,
      metadata: { alook_attempt_id: "att_3" },
    } as never)
    await expect(
      createCheckout(db, stripe, env, "u1", "a@b.test", "price_pro", false),
    ).rejects.toMatchObject({ code: "billing_subscription_exists", status: 409 })

    mocked.getBilling.mockResolvedValueOnce(null)
    await expect(createPortal(db, stripe, env, "u1")).rejects.toMatchObject({
      code: "billing_subscription_required",
      status: 409,
    })

    mocked.getBilling.mockResolvedValueOnce({ userId: "u1", customerId: "cus_1" })
    mocked.currentSubscription.mockResolvedValueOnce({ id: "sub_c", status: "canceled" })
    await expect(createPortal(db, stripe, env, "u1")).rejects.toMatchObject({
      code: "billing_subscription_required",
      status: 409,
    })

    mocked.getBilling.mockResolvedValueOnce({ userId: "u1", customerId: "cus_1" })
    mocked.currentSubscription.mockResolvedValueOnce({
      id: "sub_multi",
      status: "active",
      items: { data: [{ id: "si_1", quantity: 2 }] },
    })
    await expect(createPortal(db, stripe, env, "u1", "price_pro")).rejects.toMatchObject({
      code: "billing_subscription_unsupported",
      status: 409,
    })
  })
})
