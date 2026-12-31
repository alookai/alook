import { beforeEach, describe, expect, it, vi } from "vitest"
import type Stripe from "stripe"
import type { Database } from "@alook/shared/db"
import type { ApiEnv } from "../../types"

const mocked = vi.hoisted(() => ({
  billing: {
    getBilling: vi.fn(),
    getEffectivePlan: vi.fn(),
    getDefaultPlan: vi.fn(),
    listPrices: vi.fn(),
    applyBillingPlan: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  fanOutBotDeactivation: vi.fn(),
  fanOutMachineDisconnect: vi.fn(),
}))

vi.mock("@alook/shared/db", () => ({
  queries: {
    billing: mocked.billing,
    user: mocked.user,
  },
}))
vi.mock("../bot-fanout", () => ({
  fanOutBotDeactivation: mocked.fanOutBotDeactivation,
  fanOutMachineDisconnect: mocked.fanOutMachineDisconnect,
}))

import { reconcileBilling } from "./reconcile"

const db = {} as Database

function asyncList<T>(items: T[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item
    },
  }
}

function failingAsyncList(error: Error) {
  return {
    async *[Symbol.asyncIterator]() {
      throw error
    },
  }
}

function makeInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: "in_latest",
    status: "paid",
    amount_paid: 2000,
    billing_reason: "subscription_cycle",
    livemode: false,
    lines: {
      data: [
        {
          amount: 2000,
          parent: { subscription_item_details: { subscription: "sub_1" } },
          pricing: { price_details: { price: "price_studio" } },
        },
      ],
    },
    ...overrides,
  }
}

function makeSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_1",
    customer: "cus_owner",
    status: "active",
    created: 1_700_000_000,
    livemode: false,
    metadata: { alook_user_id: "u_owner" },
    items: {
      data: [
        {
          id: "si_1",
          quantity: 1,
          current_period_end: 1_702_592_000,
          price: {
            id: "price_studio",
            currency: "usd",
            unit_amount: 2000,
            recurring: { interval: "month", interval_count: 1 },
          },
        },
      ],
    },
    latest_invoice: makeInvoice(),
    schedule: null,
    cancel_at: null,
    cancel_at_period_end: false,
    pending_update: null,
    ...overrides,
  }
}

function makeCharge(overrides: Record<string, unknown> = {}) {
  return {
    id: "ch_latest",
    customer: "cus_owner",
    disputed: false,
    refunded: false,
    amount: 2000,
    amount_refunded: 0,
    livemode: false,
    ...overrides,
  }
}

function makeInvoicePayment(
  chargeOrPi: Record<string, unknown>,
  type: "payment_intent" | "charge" | "payment_record" = "payment_intent",
) {
  return {
    id: "inpay_1",
    status: "paid",
    livemode: false,
    payment:
      type === "payment_intent"
        ? { type, payment_intent: chargeOrPi }
        : type === "charge"
          ? { type, charge: chargeOrPi }
          : { type, payment_record: "pr_1" },
  }
}

function makeStripeStub(overrides: {
  subscription?: Record<string, unknown>
  invoicePayments?: unknown
  chargesList?: unknown
  disputesByCharge?: Record<string, unknown>
  chargeRetrieve?: (id: string) => Promise<unknown>
  piRetrieve?: (id: string) => Promise<unknown>
} = {}) {
  const sub = overrides.subscription ?? makeSubscription()
  const defaultCharge = makeCharge()
  const invoicePaymentsList = vi.fn(() =>
    overrides.invoicePayments ?? asyncList([
      makeInvoicePayment({ id: "pi_1", customer: "cus_owner", livemode: false, latest_charge: defaultCharge }),
    ]),
  )
  const chargesList = vi.fn(() => overrides.chargesList ?? asyncList([defaultCharge]))
  const disputesList = vi.fn(({ charge }: { charge: string }) => {
    const entry = overrides.disputesByCharge?.[charge]
    return entry ?? asyncList([])
  })
  const chargesRetrieve = vi.fn(
    overrides.chargeRetrieve ?? (async (id: string) => makeCharge({ id })),
  )
  const paymentIntentsRetrieve = vi.fn(
    overrides.piRetrieve
      ?? (async (id: string) => ({
        id,
        customer: "cus_owner",
        livemode: false,
        latest_charge: defaultCharge,
      })),
  )

  const stripe = {
    customers: {
      retrieve: vi.fn().mockResolvedValue({
        id: "cus_owner",
        livemode: false,
        metadata: { alook_user_id: "u_owner" },
      }),
    },
    subscriptions: {
      list: vi.fn(() => asyncList([sub])),
      retrieve: vi.fn().mockResolvedValue(sub),
    },
    invoices: {
      list: vi.fn().mockResolvedValue({ data: [makeInvoice()] }),
    },
    invoicePayments: { list: invoicePaymentsList },
    charges: { list: chargesList, retrieve: chargesRetrieve },
    paymentIntents: { retrieve: paymentIntentsRetrieve },
    disputes: { list: disputesList },
    checkout: {
      sessions: {
        retrieve: vi.fn(),
        list: vi.fn(() => asyncList([])),
      },
    },
  } as unknown as Stripe

  return {
    stripe,
    spies: {
      invoicePaymentsList,
      chargesList,
      disputesList,
      chargesRetrieve,
      paymentIntentsRetrieve,
    },
  }
}

function makeEnv() {
  const writeDataPoint = vi.fn()
  const env = {
    STRIPE_SECRET_KEY: "sk_test_fixture",
    WS_DO_WORKER: {} as Fetcher,
    ANALYTICS: { writeDataPoint },
  } as unknown as ApiEnv
  return { env, writeDataPoint }
}

function assertNoStripePii(writeDataPoint: ReturnType<typeof vi.fn>) {
  for (const [point] of writeDataPoint.mock.calls) {
    for (const blob of (point as { blobs: string[] }).blobs) {
      expect(blob).not.toMatch(/^(?:cus|ch|dp|du|in|pi|evt|sub)_|@/)
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocked.billing.getBilling.mockResolvedValue({
    userId: "u_owner",
    customerId: "cus_owner",
    subscriptionId: "sub_1",
    subscription: {
      plan: { id: "studio", displayName: "Studio" },
      status: "active",
      currentPeriodEnd: "2023-12-14T22:13:20.000Z",
      cancelAt: null,
      scheduledChange: null,
    },
    revision: 3,
    checkoutAttempt: null,
  })
  mocked.billing.getEffectivePlan.mockResolvedValue({
    plan: { id: "studio", displayName: "Studio" },
    isFounder: false,
  })
  mocked.billing.getDefaultPlan.mockResolvedValue({ id: "free", displayName: "Free" })
  mocked.billing.listPrices.mockResolvedValue([
    { priceId: "price_studio", planId: "studio", displayName: "Studio", sortOrder: 1 },
  ])
  mocked.user.getUserInternal.mockResolvedValue({ id: "u_owner", deletedAt: null, isBot: false })
  mocked.billing.applyBillingPlan.mockResolvedValue({
    applied: true,
    deactivatedBotIds: [],
    disconnectedMachines: [],
  })
})

describe("reconcileBilling payment standing", () => {
  it.each([
    ["needs_response", "active", "revoked_dispute_active"],
    ["under_review", "past_due", "revoked_dispute_active"],
    ["warning_needs_response", "active", "revoked_dispute_active"],
    ["warning_under_review", "past_due", "revoked_dispute_active"],
    ["lost", "active", "revoked_dispute_lost"],
    ["future_unknown_status", "active", "revoked_dispute_active"],
  ] as const)(
    "revokes paid entitlement to free on dispute status %s (%s subscription) and runs fanout",
    async (status, subStatus, expectedTarget) => {
      const disputedCharge = makeCharge({ disputed: true })
      const { stripe, spies } = makeStripeStub({
        subscription: makeSubscription({ status: subStatus }),
        invoicePayments: asyncList([
          makeInvoicePayment({
            id: "pi_1",
            customer: "cus_owner",
            livemode: false,
            latest_charge: disputedCharge,
          }),
        ]),
        chargesList: asyncList([disputedCharge]),
        disputesByCharge: {
          ch_latest: asyncList([{ id: "dp_1", status, livemode: false }]),
        },
      })
      mocked.billing.applyBillingPlan.mockResolvedValueOnce({
        applied: true,
        deactivatedBotIds: ["bot_overflow"],
        disconnectedMachines: [{ machineId: "mach_overflow", userId: "u_owner", doName: "machine:mach_overflow" }],
      })
      const { env, writeDataPoint } = makeEnv()

      const result = await reconcileBilling(db, stripe, env, "u_owner")
      expect(result).toBe("applied")
      expect(spies.disputesList).toHaveBeenCalledWith({ charge: "ch_latest", limit: 100 })
      expect(mocked.billing.applyBillingPlan).toHaveBeenCalledWith(
        db,
        expect.anything(),
        expect.objectContaining({ subscriptionId: "sub_1" }),
        "free",
      )
      expect(mocked.fanOutBotDeactivation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ ownerId: "u_owner", bot: "bot_overflow" }),
      )
      expect(mocked.fanOutMachineDisconnect).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          machines: [{ machineId: "mach_overflow", userId: "u_owner", doName: "machine:mach_overflow" }],
        }),
      )
      expect(writeDataPoint).toHaveBeenCalledTimes(1)
      expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
        blobs: expect.arrayContaining([
          "operation",
          "billing.entitlement_standing",
          "u_owner",
          "billing",
          expectedTarget,
          "ok",
        ]),
      }))
      assertNoStripePii(writeDataPoint)
    },
  )

  it.each(["won", "warning_closed", "prevented"] as const)(
    "restores paid entitlement when dispute resolves to %s without refund and emits restored_standing_clear",
    async (status) => {
      mocked.billing.getEffectivePlan.mockResolvedValueOnce({
        plan: { id: "free", displayName: "Free" },
        isFounder: false,
      })
      const clearedCharge = makeCharge({ disputed: true, refunded: false })
      const { stripe } = makeStripeStub({
        invoicePayments: asyncList([
          makeInvoicePayment({
            id: "pi_1",
            customer: "cus_owner",
            livemode: false,
            latest_charge: clearedCharge,
          }),
        ]),
        chargesList: asyncList([clearedCharge]),
        disputesByCharge: {
          ch_latest: asyncList([{ id: "dp_clear", status, livemode: false }]),
        },
      })
      const { env, writeDataPoint } = makeEnv()

      expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("applied")
      expect(mocked.billing.applyBillingPlan).toHaveBeenCalledWith(
        db,
        expect.anything(),
        expect.objectContaining({ subscriptionId: "sub_1" }),
        "studio",
      )
      expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
        blobs: expect.arrayContaining([
          "operation",
          "billing.entitlement_standing",
          "u_owner",
          "billing",
          "restored_standing_clear",
          "ok",
        ]),
      }))
      assertNoStripePii(writeDataPoint)
    },
  )

  it("keeps entitlement revoked on prevented dispute when Stripe auto-refunded the charge", async () => {
    const preventedCharge = makeCharge({ disputed: true, refunded: true, amount_refunded: 2000 })
    const { stripe } = makeStripeStub({
      invoicePayments: asyncList([
        makeInvoicePayment({
          id: "pi_1",
          customer: "cus_owner",
          livemode: false,
          latest_charge: preventedCharge,
        }),
      ]),
      chargesList: asyncList([preventedCharge]),
      disputesByCharge: {
        ch_latest: asyncList([{ id: "dp_prev", status: "prevented", livemode: false }]),
      },
    })
    const { env, writeDataPoint } = makeEnv()

    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("applied")
    expect(mocked.billing.applyBillingPlan).toHaveBeenCalledWith(
      db,
      expect.anything(),
      expect.anything(),
      "free",
    )
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["revoked_full_refund", "ok"]),
    }))
  })

  it("fails closed when a charge has both a won dispute and another active or lost dispute", async () => {
    const disputedCharge = makeCharge({ disputed: true })
    const { stripe } = makeStripeStub({
      invoicePayments: asyncList([
        makeInvoicePayment({
          id: "pi_1",
          customer: "cus_owner",
          livemode: false,
          latest_charge: disputedCharge,
        }),
      ]),
      chargesList: asyncList([disputedCharge]),
      disputesByCharge: {
        ch_latest: asyncList([
          { id: "dp_1", status: "won", livemode: false },
          { id: "dp_2", status: "needs_response", livemode: false },
        ]),
      },
    })
    const { env } = makeEnv()

    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("applied")
    expect(mocked.billing.applyBillingPlan).toHaveBeenCalledWith(
      db,
      expect.anything(),
      expect.anything(),
      "free",
    )
  })

  it("catches earlier-cycle disputes on the same subscription via charges.list(created >= sub.created)", async () => {
    const month2Charge = makeCharge({ id: "ch_month2", disputed: false })
    const month1Disputed = makeCharge({ id: "ch_month1", disputed: true })
    const { stripe, spies } = makeStripeStub({
      invoicePayments: asyncList([
        makeInvoicePayment({
          id: "pi_m2",
          customer: "cus_owner",
          livemode: false,
          latest_charge: month2Charge,
        }),
      ]),
      chargesList: asyncList([month2Charge, month1Disputed]),
      disputesByCharge: {
        ch_month1: asyncList([{ id: "dp_m1", status: "needs_response", livemode: false }]),
      },
    })
    const { env } = makeEnv()

    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("applied")
    expect(spies.chargesList).toHaveBeenCalledWith({
      customer: "cus_owner",
      created: { gte: 1_700_000_000 },
      limit: 100,
    })
    expect(spies.disputesList).toHaveBeenCalledTimes(1)
    expect(spies.disputesList).toHaveBeenCalledWith({ charge: "ch_month1", limit: 100 })
    expect(mocked.billing.applyBillingPlan).toHaveBeenCalledWith(
      db,
      expect.anything(),
      expect.anything(),
      "free",
    )
  })

  it("skips disputes.list fast-path when no charges are disputed and avoids false restore on new signups", async () => {
    mocked.billing.getBilling.mockResolvedValueOnce({
      userId: "u_owner",
      customerId: "cus_owner",
      subscriptionId: null,
      subscription: null,
      revision: 1,
      checkoutAttempt: null,
    })
    mocked.billing.getEffectivePlan.mockResolvedValueOnce({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
    })
    const { stripe, spies } = makeStripeStub()
    const { env, writeDataPoint } = makeEnv()

    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("applied")
    expect(spies.disputesList).not.toHaveBeenCalled()
    expect(mocked.billing.applyBillingPlan).toHaveBeenCalledWith(
      db,
      expect.anything(),
      expect.objectContaining({ subscriptionId: "sub_1" }),
      "studio",
    )
    expect(writeDataPoint).not.toHaveBeenCalled()
  })

  it("emits billing.entitlement_standing once after CAS retry succeeds and not on already-applied replay", async () => {
    const disputedCharge = makeCharge({ disputed: true })
    const { stripe } = makeStripeStub({
      invoicePayments: asyncList([
        makeInvoicePayment({
          id: "pi_1",
          customer: "cus_owner",
          livemode: false,
          latest_charge: disputedCharge,
        }),
      ]),
      chargesList: asyncList([disputedCharge]),
      disputesByCharge: {
        ch_latest: asyncList([{ id: "dp_1", status: "needs_response", livemode: false }]),
      },
    })
    mocked.billing.applyBillingPlan
      .mockResolvedValueOnce({ applied: false, deactivatedBotIds: [], disconnectedMachines: [] })
      .mockResolvedValueOnce({ applied: true, deactivatedBotIds: [], disconnectedMachines: [] })
    const { env, writeDataPoint } = makeEnv()

    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("applied")
    expect(mocked.billing.applyBillingPlan).toHaveBeenCalledTimes(2)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)

    // Replayed webhook after already downgraded to free returns verified_already_applied with 0 WAE
    mocked.billing.getEffectivePlan.mockResolvedValueOnce({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
    })
    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("verified_already_applied")
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
  })

  it("preserves $0 promo invoices without calling invoicePayments.list", async () => {
    const zeroInvoice = makeInvoice({ amount_paid: 0 })
    const { stripe, spies } = makeStripeStub({
      subscription: makeSubscription({ latest_invoice: zeroInvoice }),
      chargesList: asyncList([]),
    })
    const { env } = makeEnv()

    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("verified_already_applied")
    expect(spies.invoicePaymentsList).not.toHaveBeenCalled()
    expect(mocked.billing.applyBillingPlan).not.toHaveBeenCalled()
  })

  it("preserves paid_out_of_band / zero-charge invoices", async () => {
    const { stripe } = makeStripeStub({
      invoicePayments: asyncList([makeInvoicePayment({}, "payment_record")]),
      chargesList: asyncList([]),
    })
    const { env } = makeEnv()

    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("verified_already_applied")
    expect(mocked.billing.applyBillingPlan).not.toHaveBeenCalled()
  })

  it("revokes on full refund of latest paid invoice and preserves partial or multi-payment partial refunds", async () => {
    const { env, writeDataPoint } = makeEnv()
    const partialCharge = makeCharge({ refunded: false, amount_refunded: 500 })
    const partialStub = makeStripeStub({
      invoicePayments: asyncList([makeInvoicePayment(partialCharge, "charge")]),
      chargesList: asyncList([partialCharge]),
    })
    expect(await reconcileBilling(db, partialStub.stripe, env, "u_owner")).toBe("verified_already_applied")

    const splitRefunded = makeCharge({ id: "ch_a", refunded: true, amount_refunded: 1000 })
    const splitActive = makeCharge({ id: "ch_b", refunded: false, amount_refunded: 0 })
    const splitStub = makeStripeStub({
      invoicePayments: asyncList([
        makeInvoicePayment(splitRefunded, "charge"),
        makeInvoicePayment(splitActive, "charge"),
      ]),
      chargesList: asyncList([splitRefunded, splitActive]),
    })
    expect(await reconcileBilling(db, splitStub.stripe, env, "u_owner")).toBe("verified_already_applied")

    const fullRefundCharge = makeCharge({ id: "ch_full", refunded: true, amount_refunded: 2000 })
    const fullStub = makeStripeStub({
      invoicePayments: asyncList([
        { id: "inpay_str", status: "paid", livemode: false, payment: { type: "charge", charge: "ch_full" } },
      ]),
      chargesList: asyncList([fullRefundCharge]),
      chargeRetrieve: async () => fullRefundCharge,
    })
    expect(await reconcileBilling(db, fullStub.stripe, env, "u_owner")).toBe("applied")
    expect(mocked.billing.applyBillingPlan).toHaveBeenCalledWith(
      db,
      expect.anything(),
      expect.anything(),
      "free",
    )
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["revoked_full_refund", "ok"]),
    }))
  })

  it("retrieves unexpanded payment_intent and string latest_charge cleanly", async () => {
    const refundedCharge = makeCharge({ id: "ch_nested", refunded: true, amount_refunded: 2000 })
    const { stripe, spies } = makeStripeStub({
      invoicePayments: asyncList([
        {
          id: "inpay_pi",
          status: "paid",
          livemode: false,
          payment: { type: "payment_intent", payment_intent: "pi_str" },
        },
      ]),
      chargesList: asyncList([]),
      piRetrieve: async () => ({
        id: "pi_str",
        customer: "cus_owner",
        livemode: false,
        latest_charge: "ch_nested",
      }),
      chargeRetrieve: async () => refundedCharge,
    })
    const { env } = makeEnv()

    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("applied")
    expect(spies.paymentIntentsRetrieve).toHaveBeenCalledWith("pi_str", { expand: ["latest_charge"] })
    expect(spies.chargesRetrieve).toHaveBeenCalledWith("ch_nested")
  })

  it("fails closed on charge customer mismatch and livemode mismatch with granular WAE codes", async () => {
    const { env, writeDataPoint } = makeEnv()
    const foreignCharge = makeCharge({ customer: "cus_foreign" })
    const mismatchStub = makeStripeStub({
      invoicePayments: asyncList([makeInvoicePayment(foreignCharge, "charge")]),
      chargesList: asyncList([]),
    })
    await expect(
      reconcileBilling(db, mismatchStub.stripe, env, "u_owner"),
    ).rejects.toMatchObject({ code: "BILLING_CUSTOMER_MISMATCH", status: 503 })
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["standing_check", "error", "customer_mismatch"]),
    }))

    const liveCharge = makeCharge({ livemode: true })
    const envStub = makeStripeStub({
      invoicePayments: asyncList([makeInvoicePayment(liveCharge, "charge")]),
      chargesList: asyncList([]),
    })
    await expect(
      reconcileBilling(db, envStub.stripe, env, "u_owner"),
    ).rejects.toMatchObject({ code: "BILLING_ENVIRONMENT_MISMATCH", status: 503 })
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["standing_check", "error", "env_mismatch"]),
    }))
    assertNoStripePii(writeDataPoint)
  })

  it.each([
    [
      "invoice_payments_failed",
      () => makeStripeStub({ invoicePayments: failingAsyncList(new Error("ip 500")) }),
    ],
    [
      "charges_list_failed",
      () => makeStripeStub({ chargesList: failingAsyncList(new Error("charges 500")) }),
    ],
    [
      "disputes_list_failed",
      () => {
        const c = makeCharge({ disputed: true })
        return makeStripeStub({
          invoicePayments: asyncList([makeInvoicePayment(c, "charge")]),
          chargesList: asyncList([c]),
          disputesByCharge: { ch_latest: failingAsyncList(new Error("disputes 500")) },
        })
      },
    ],
  ] as const)("propagates transient Stripe failure (%s) without mutating entitlements", async (code, build) => {
    const { stripe } = build()
    const { env, writeDataPoint } = makeEnv()

    await expect(reconcileBilling(db, stripe, env, "u_owner")).rejects.toThrow()
    expect(mocked.billing.applyBillingPlan).not.toHaveBeenCalled()
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "operation",
        "billing.entitlement_standing",
        "u_owner",
        "billing",
        "standing_check",
        "error",
        code,
      ]),
    }))
    assertNoStripePii(writeDataPoint)
  })

  it("ignores Founder conversion when initial paid invoice is disputed", async () => {
    mocked.billing.getBilling.mockResolvedValueOnce({
      userId: "u_owner",
      customerId: "cus_owner",
      subscriptionId: null,
      subscription: null,
      revision: 1,
      checkoutAttempt: {
        id: "att_founder",
        priceId: "price_studio",
        email: "f@example.test",
        origin: "https://alook.ai",
        startedAt: 1,
        sessionId: "cs_1",
        founderAcknowledged: true,
      },
    })
    mocked.billing.getEffectivePlan.mockResolvedValueOnce({
      plan: { id: "house", displayName: "House" },
      isFounder: true,
    })
    const disputedCharge = makeCharge({ disputed: true })
    const { stripe } = makeStripeStub({
      subscription: makeSubscription({
        metadata: { alook_user_id: "u_owner", alook_attempt_id: "att_founder" },
      }),
      invoicePayments: asyncList([makeInvoicePayment(disputedCharge, "charge")]),
      chargesList: asyncList([disputedCharge]),
      disputesByCharge: {
        ch_latest: asyncList([{ id: "dp_f", status: "needs_response", livemode: false }]),
      },
    })
    const { env } = makeEnv()

    expect(await reconcileBilling(db, stripe, env, "u_owner")).toBe("ignored")
    expect(mocked.billing.applyBillingPlan).not.toHaveBeenCalled()
  })
})
