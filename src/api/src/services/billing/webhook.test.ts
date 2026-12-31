import { beforeEach, describe, expect, it, vi } from "vitest"
import Stripe from "stripe"
import type { Database } from "@alook/shared/db"
import type { ApiEnv } from "../../types"
import { ApiBillingError } from "./client"

const mocked = vi.hoisted(() => ({
  getBillingByCustomer: vi.fn(),
  getBilling: vi.fn(),
  getEffectivePlan: vi.fn(),
  updateBilling: vi.fn(),
  reconcileBilling: vi.fn(),
  deliverInvoicePurchase: vi.fn(),
}))
vi.mock("@alook/shared/db", () => ({ queries: { billing: mocked } }))
vi.mock("./reconcile", () => ({ reconcileBilling: mocked.reconcileBilling }))
vi.mock("./purchase-analytics", () => ({ deliverInvoicePurchase: mocked.deliverInvoicePurchase }))
import { handleBillingWebhook } from "./webhook"

const db = {} as Database
const stripe = new Stripe("sk_test_fixture")
const env = {
  STRIPE_SECRET_KEY: "sk_test_fixture",
  STRIPE_WEBHOOK_SECRET: "whsec_fixture",
} as unknown as ApiEnv

const eventBody = (
  type: string,
  object: Record<string, unknown>,
  livemode = false,
) => JSON.stringify({
  id: "evt_fixture",
  object: "event",
  type,
  livemode,
  data: { object },
}, null, 2)

const body = (
  object: Record<string, unknown> = { id: "in_fixture", customer: "cus_owner" },
  livemode = false,
) => eventBody("invoice.paid", object, livemode)

const signature = (raw: string) =>
  stripe.webhooks.generateTestHeaderString({ payload: raw, secret: env.STRIPE_WEBHOOK_SECRET! })

function analyticsEnv() {
  const writeDataPoint = vi.fn()
  return {
    env: { ...env, ANALYTICS: { writeDataPoint } } as unknown as ApiEnv,
    writeDataPoint,
  }
}

function assertZeroStripePii(writeDataPoint: ReturnType<typeof vi.fn>) {
  for (const [point] of writeDataPoint.mock.calls) {
    const blobs = (point as { blobs: string[] }).blobs
    for (const blob of blobs) {
      expect(blob).not.toMatch(/^(?:cus|ch|dp|du|in|pi|evt|sub)_|@/)
    }
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  mocked.getBillingByCustomer.mockResolvedValue({
    userId: "owner",
    customerId: "cus_owner",
    revision: 2,
  })
  mocked.reconcileBilling.mockResolvedValue("applied")
})

describe("Stripe signed ingress", () => {
  it("verifies the untouched formatted body and reconciles its server-owned customer", async () => {
    const raw = body()
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.reconcileBilling).toHaveBeenCalledWith(db, stripe, env, "owner")
    expect(mocked.deliverInvoicePurchase).toHaveBeenCalledWith(
      db,
      stripe,
      env,
      expect.objectContaining({ customer: "cus_owner" }),
      "owner",
    )
    expect(mocked.reconcileBilling.mock.invocationCallOrder[0]).toBeLessThan(
      mocked.deliverInvoicePurchase.mock.invocationCallOrder[0],
    )
  })

  it("rejects missing webhook secret before parsing or database access", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    const noSecretEnv = { ...aEnv, STRIPE_WEBHOOK_SECRET: undefined } as unknown as ApiEnv
    await expect(
      handleBillingWebhook(db, stripe, noSecretEnv, body(), "sig"),
    ).rejects.toMatchObject({ code: "BILLING_UNAVAILABLE", status: 503 })
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "billing.webhook", "error", "billing_unavailable"]),
    }))
  })

  it.each([null, "invalid"])("rejects missing or invalid signatures before database access", async (header) => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    await expect(
      handleBillingWebhook(db, stripe, aEnv, body(), header),
    ).rejects.toMatchObject({ code: "BILLING_SIGNATURE_INVALID", status: 400 })
    expect(mocked.getBillingByCustomer).not.toHaveBeenCalled()
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "billing.webhook", "error", "signature_invalid"]),
    }))
  })

  it("rejects a parsed-and-reserialized body against the original signature", async () => {
    const raw = body()
    await expect(
      handleBillingWebhook(db, stripe, env, JSON.stringify(JSON.parse(raw)), signature(raw)),
    ).rejects.toMatchObject({ code: "BILLING_SIGNATURE_INVALID" })
  })

  it("rejects the wrong Stripe environment before touching entitlements", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    const raw = body(undefined, true)
    await expect(
      handleBillingWebhook(db, stripe, aEnv, raw, signature(raw)),
    ).rejects.toMatchObject({ code: "BILLING_ENVIRONMENT_MISMATCH" })
    expect(mocked.reconcileBilling).not.toHaveBeenCalled()
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "billing.webhook", "invoice", "error", "env_mismatch"]),
    }))
  })

  it("lets a durable reconciliation failure propagate for webhook retry", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    mocked.reconcileBilling.mockRejectedValue(new Error("D1 unavailable"))
    const raw = body()
    await expect(handleBillingWebhook(db, stripe, aEnv, raw, signature(raw))).rejects.toThrow("D1 unavailable")
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "billing.webhook", "invoice", "error", "reconcile_failed"]),
    }))
  })

  it("acknowledges reconciled billing when purchase analytics fails", async () => {
    mocked.deliverInvoicePurchase.mockRejectedValue(new Error("analytics unavailable"))
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    const raw = body()
    await expect(handleBillingWebhook(db, stripe, env, raw, signature(raw))).resolves.toBeUndefined()
    expect(warning).toHaveBeenCalledWith("billing_purchase_analytics_failed", { invoiceId: "in_fixture" })
    warning.mockRestore()
  })

  it("does not claim or deliver analytics when reconciliation is ignored", async () => {
    mocked.reconcileBilling.mockResolvedValue("ignored")
    const raw = body()
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.deliverInvoicePurchase).not.toHaveBeenCalled()
  })

  it("delivers analytics after verifying that the projection was already applied", async () => {
    mocked.reconcileBilling.mockResolvedValue("verified_already_applied")
    const raw = body()
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.deliverInvoicePurchase).toHaveBeenCalledOnce()
  })

  it("reconciles duplicates again instead of treating event receipt as completed work", async () => {
    const raw = body()
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.reconcileBilling).toHaveBeenCalledTimes(2)
  })

  it("recovers a customer created before local persistence only for the matching reserved attempt", async () => {
    mocked.getBillingByCustomer.mockResolvedValue(null)
    vi.spyOn(stripe.customers, "retrieve").mockResolvedValue({
      id: "cus_owner",
      livemode: false,
      metadata: { alook_user_id: "owner", alook_attempt_id: "attempt" },
    } as unknown as Stripe.Response<Stripe.Customer>)
    mocked.getBilling.mockResolvedValue({
      userId: "owner",
      customerId: null,
      checkoutAttempt: { id: "attempt" },
      revision: 1,
    })
    mocked.getEffectivePlan.mockResolvedValue({ isFounder: false })
    mocked.updateBilling.mockResolvedValue({ userId: "owner", customerId: "cus_owner", revision: 2 })
    const raw = body()
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.updateBilling).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ revision: 1 }),
      { customerId: "cus_owner" },
    )
    expect(mocked.reconcileBilling).toHaveBeenCalledWith(db, stripe, env, "owner")
  })

  it("reports retry_required when customer adoption hits a CAS conflict", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    mocked.getBillingByCustomer.mockResolvedValue(null)
    vi.spyOn(stripe.customers, "retrieve").mockResolvedValue({
      id: "cus_owner",
      livemode: false,
      metadata: { alook_user_id: "owner", alook_attempt_id: "attempt" },
    } as unknown as Stripe.Response<Stripe.Customer>)
    mocked.getBilling.mockResolvedValue({
      userId: "owner",
      customerId: null,
      checkoutAttempt: { id: "attempt" },
      revision: 1,
    })
    mocked.getEffectivePlan.mockResolvedValue({ isFounder: false })
    mocked.updateBilling.mockResolvedValue(null)
    const raw = body()
    await expect(
      handleBillingWebhook(db, stripe, aEnv, raw, signature(raw)),
    ).rejects.toMatchObject({ code: "BILLING_RETRY_REQUIRED", status: 503 })
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "billing.webhook", "invoice", "error", "retry_required"]),
    }))
  })

  it("reports customer_retrieve_failed when unknown-customer lookup throws", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    mocked.getBillingByCustomer.mockResolvedValue(null)
    vi.spyOn(stripe.customers, "retrieve").mockRejectedValue(new Error("stripe down"))
    const raw = body()
    await expect(handleBillingWebhook(db, stripe, aEnv, raw, signature(raw))).rejects.toThrow("stripe down")
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "operation",
        "billing.webhook",
        "invoice",
        "error",
        "customer_retrieve_failed",
      ]),
    }))
  })

  it("does not adopt a foreign or obsolete attempt's customer", async () => {
    mocked.getBillingByCustomer.mockResolvedValue(null)
    vi.spyOn(stripe.customers, "retrieve").mockResolvedValue({
      id: "cus_owner",
      livemode: false,
      metadata: { alook_user_id: "owner", alook_attempt_id: "old" },
    } as unknown as Stripe.Response<Stripe.Customer>)
    mocked.getBilling.mockResolvedValue({
      userId: "owner",
      customerId: null,
      checkoutAttempt: { id: "new" },
    })
    const raw = body()
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.updateBilling).not.toHaveBeenCalled()
    expect(mocked.reconcileBilling).not.toHaveBeenCalled()
  })

  it("maps ApiBillingError codes from reconcileBilling to granular WAE error codes", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    mocked.reconcileBilling.mockRejectedValueOnce(new ApiBillingError("BILLING_RETRY_REQUIRED", 503))
    const raw = body()
    await expect(
      handleBillingWebhook(db, stripe, aEnv, raw, signature(raw)),
    ).rejects.toMatchObject({ code: "BILLING_RETRY_REQUIRED" })
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "billing.webhook", "invoice", "error", "retry_required"]),
    }))

    mocked.reconcileBilling.mockRejectedValueOnce(new ApiBillingError("BILLING_UNAVAILABLE", 503))
    await expect(
      handleBillingWebhook(db, stripe, aEnv, raw, signature(raw)),
    ).rejects.toMatchObject({ code: "BILLING_UNAVAILABLE" })
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "operation",
        "billing.webhook",
        "invoice",
        "error",
        "billing_unavailable",
      ]),
    }))
  })
})

describe("Stripe dispute and refund webhook ingress", () => {
  it.each([
    ["charge.dispute.created", "dispute_created"],
    ["charge.dispute.updated", "dispute_updated"],
    ["charge.dispute.closed", "dispute_closed"],
    ["charge.dispute.funds_withdrawn", "dispute_funds"],
    ["charge.dispute.funds_reinstated", "dispute_funds"],
  ] as const)("resolves customerId via charges.retrieve for %s and reconciles", async (type, expectedTarget) => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    const retrieveCharge = vi.spyOn(stripe.charges, "retrieve").mockResolvedValue({
      id: "ch_disputed",
      customer: "cus_owner",
      livemode: false,
    } as unknown as Stripe.Response<Stripe.Charge>)
    const raw = eventBody(type, {
      id: "dp_1",
      object: "dispute",
      charge: "ch_disputed",
      payment_intent: "pi_1",
      status: "needs_response",
      livemode: false,
    })
    await handleBillingWebhook(db, stripe, aEnv, raw, signature(raw))
    expect(retrieveCharge).toHaveBeenCalledWith("ch_disputed")
    expect(mocked.reconcileBilling).toHaveBeenCalledWith(db, stripe, aEnv, "owner")
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "billing.webhook", "owner", "billing", expectedTarget, "ok"]),
    }))
    assertZeroStripePii(writeDataPoint)
  })

  it("uses expanded dispute.charge without calling charges.retrieve", async () => {
    const retrieveCharge = vi.spyOn(stripe.charges, "retrieve")
    const raw = eventBody("charge.dispute.created", {
      id: "dp_expanded",
      object: "dispute",
      charge: { id: "ch_exp", customer: "cus_owner", livemode: false },
      payment_intent: null,
      status: "needs_response",
      livemode: false,
    })
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(retrieveCharge).not.toHaveBeenCalled()
    expect(mocked.reconcileBilling).toHaveBeenCalledWith(db, stripe, env, "owner")
  })

  it("falls back to payment_intent lookup when charge has no customer", async () => {
    vi.spyOn(stripe.charges, "retrieve").mockResolvedValue({
      id: "ch_nocust",
      customer: null,
      livemode: false,
    } as unknown as Stripe.Response<Stripe.Charge>)
    const retrievePi = vi.spyOn(stripe.paymentIntents, "retrieve").mockResolvedValue({
      id: "pi_owner",
      customer: "cus_owner",
      livemode: false,
    } as unknown as Stripe.Response<Stripe.PaymentIntent>)
    const raw = eventBody("charge.dispute.created", {
      id: "dp_pi",
      object: "dispute",
      charge: "ch_nocust",
      payment_intent: "pi_owner",
      status: "needs_response",
      livemode: false,
    })
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(retrievePi).toHaveBeenCalledWith("pi_owner")
    expect(mocked.reconcileBilling).toHaveBeenCalledWith(db, stripe, env, "owner")
  })

  it("rejects livemode mismatch on retrieved dispute charge and emits env_mismatch", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    vi.spyOn(stripe.charges, "retrieve").mockResolvedValue({
      id: "ch_live",
      customer: "cus_owner",
      livemode: true,
    } as unknown as Stripe.Response<Stripe.Charge>)
    const raw = eventBody("charge.dispute.created", {
      id: "dp_mode",
      object: "dispute",
      charge: "ch_live",
      payment_intent: null,
      status: "needs_response",
      livemode: false,
    })
    await expect(
      handleBillingWebhook(db, stripe, aEnv, raw, signature(raw)),
    ).rejects.toMatchObject({ code: "BILLING_ENVIRONMENT_MISMATCH", status: 503 })
    expect(mocked.reconcileBilling).not.toHaveBeenCalled()
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "operation",
        "billing.webhook",
        "dispute_created",
        "error",
        "env_mismatch",
      ]),
    }))
    assertZeroStripePii(writeDataPoint)
  })

  it("propagates transient charge retrieve failures for Stripe retry", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    vi.spyOn(stripe.charges, "retrieve").mockRejectedValue(new Error("stripe timeout"))
    const raw = eventBody("charge.dispute.created", {
      id: "dp_err",
      object: "dispute",
      charge: "ch_err",
      payment_intent: null,
      status: "needs_response",
      livemode: false,
    })
    await expect(handleBillingWebhook(db, stripe, aEnv, raw, signature(raw))).rejects.toThrow("stripe timeout")
    expect(mocked.reconcileBilling).not.toHaveBeenCalled()
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "operation",
        "billing.webhook",
        "dispute_created",
        "error",
        "customer_retrieve_failed",
      ]),
    }))
    assertZeroStripePii(writeDataPoint)
  })

  it("records 0-PII customer_unresolved when dispute cannot resolve a customer", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    vi.spyOn(stripe.charges, "retrieve").mockResolvedValue({
      id: "ch_guest",
      customer: null,
      livemode: false,
    } as unknown as Stripe.Response<Stripe.Charge>)
    const raw = eventBody("charge.dispute.created", {
      id: "dp_guest",
      object: "dispute",
      charge: "ch_guest",
      payment_intent: null,
      status: "needs_response",
      livemode: false,
    })
    await expect(handleBillingWebhook(db, stripe, aEnv, raw, signature(raw))).resolves.toBeUndefined()
    expect(mocked.getBillingByCustomer).not.toHaveBeenCalled()
    expect(mocked.reconcileBilling).not.toHaveBeenCalled()
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "operation",
        "billing.webhook",
        "dispute_created",
        "error",
        "customer_unresolved",
      ]),
    }))
    assertZeroStripePii(writeDataPoint)
  })

  it("reconciles on full charge.refunded and skips partial charge.refunded", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    const partialRaw = eventBody("charge.refunded", {
      id: "ch_partial",
      object: "charge",
      customer: "cus_owner",
      refunded: false,
      amount: 2000,
      amount_refunded: 500,
      livemode: false,
    })
    await handleBillingWebhook(db, stripe, aEnv, partialRaw, signature(partialRaw))
    expect(mocked.reconcileBilling).not.toHaveBeenCalled()
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["operation", "billing.webhook", "charge_refunded", "ok"]),
    }))

    const fullRaw = eventBody("charge.refunded", {
      id: "ch_full",
      object: "charge",
      customer: "cus_owner",
      refunded: true,
      amount: 2000,
      amount_refunded: 2000,
      livemode: false,
    })
    await handleBillingWebhook(db, stripe, aEnv, fullRaw, signature(fullRaw))
    expect(mocked.reconcileBilling).toHaveBeenCalledWith(db, stripe, aEnv, "owner")
    assertZeroStripePii(writeDataPoint)
  })

  it("ignores charge.refund.updated without looking up billing", async () => {
    const raw = eventBody("charge.refund.updated", {
      id: "re_1",
      object: "refund",
      charge: "ch_1",
      livemode: false,
    })
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.getBillingByCustomer).not.toHaveBeenCalled()
    expect(mocked.reconcileBilling).not.toHaveBeenCalled()
  })

  it("handles subscription, checkout, and schedule event categories", async () => {
    const { env: aEnv, writeDataPoint } = analyticsEnv()
    for (const [type, target] of [
      ["customer.subscription.updated", "subscription"],
      ["checkout.session.completed", "checkout"],
      ["subscription_schedule.updated", "schedule"],
    ] as const) {
      const raw = eventBody(type, { id: "obj_1", customer: "cus_owner" })
      await handleBillingWebhook(db, stripe, aEnv, raw, signature(raw))
      expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
        blobs: expect.arrayContaining(["operation", "billing.webhook", target, "ok"]),
      }))
    }
    assertZeroStripePii(writeDataPoint)
  })
})

it("ignores a validly signed unrelated event without looking up billing", async () => {
  const raw = JSON.stringify({ ...JSON.parse(body()), type: "payment_intent.succeeded" })
  await handleBillingWebhook(db, stripe, env, raw, signature(raw))
  expect(mocked.getBillingByCustomer).not.toHaveBeenCalled()
  expect(mocked.reconcileBilling).not.toHaveBeenCalled()
})
