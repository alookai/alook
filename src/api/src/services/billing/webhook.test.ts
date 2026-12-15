import { beforeEach, describe, expect, it, vi } from "vitest"
import Stripe from "stripe"
import type { Database } from "@alook/shared/db"
import type { ApiEnv } from "../../types"
const mocked = vi.hoisted(() => ({ getBillingByCustomer: vi.fn(), getBilling: vi.fn(), getEffectivePlan: vi.fn(), updateBilling: vi.fn(), reconcileBilling: vi.fn(), deliverInvoicePurchase: vi.fn() }))
vi.mock("@alook/shared/db", () => ({ queries: { billing: mocked } }))
vi.mock("./reconcile", () => ({ reconcileBilling: mocked.reconcileBilling }))
vi.mock("./purchase-analytics", () => ({ deliverInvoicePurchase: mocked.deliverInvoicePurchase }))
import { handleBillingWebhook } from "./webhook"

const db = {} as Database
const stripe = new Stripe("sk_test_fixture")
const env = { STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: "whsec_fixture" } as unknown as ApiEnv
const body = (object: Record<string, unknown> = { id: "in_fixture", customer: "cus_owner" }, livemode = false) => JSON.stringify({
  id: "evt_fixture", object: "event", type: "invoice.paid", livemode, data: { object },
}, null, 2)
const signature = (raw: string) => stripe.webhooks.generateTestHeaderString({ payload: raw, secret: env.STRIPE_WEBHOOK_SECRET! })

beforeEach(() => {
  vi.resetAllMocks()
  mocked.getBillingByCustomer.mockResolvedValue({ userId: "owner", customerId: "cus_owner", revision: 2 })
  mocked.reconcileBilling.mockResolvedValue("applied")
})

describe("Stripe signed ingress", () => {
  it("verifies the untouched formatted body and reconciles its server-owned customer", async () => {
    const raw = body()
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.reconcileBilling).toHaveBeenCalledWith(db, stripe, env, "owner")
    expect(mocked.deliverInvoicePurchase).toHaveBeenCalledWith(db, stripe, env, expect.objectContaining({ customer: "cus_owner" }), "owner")
    expect(mocked.reconcileBilling.mock.invocationCallOrder[0]).toBeLessThan(mocked.deliverInvoicePurchase.mock.invocationCallOrder[0])
  })
  it.each([null, "invalid"])("rejects missing or invalid signatures before database access", async (header) => {
    await expect(handleBillingWebhook(db, stripe, env, body(), header)).rejects.toMatchObject({ code: "BILLING_SIGNATURE_INVALID", status: 400 })
    expect(mocked.getBillingByCustomer).not.toHaveBeenCalled()
  })
  it("rejects a parsed-and-reserialized body against the original signature", async () => {
    const raw = body()
    await expect(handleBillingWebhook(db, stripe, env, JSON.stringify(JSON.parse(raw)), signature(raw))).rejects.toMatchObject({ code: "BILLING_SIGNATURE_INVALID" })
  })
  it("rejects the wrong Stripe environment before touching entitlements", async () => {
    const raw = body(undefined, true)
    await expect(handleBillingWebhook(db, stripe, env, raw, signature(raw))).rejects.toMatchObject({ code: "BILLING_ENVIRONMENT_MISMATCH" })
    expect(mocked.reconcileBilling).not.toHaveBeenCalled()
  })
  it("lets a durable reconciliation failure propagate for webhook retry", async () => {
    mocked.reconcileBilling.mockRejectedValue(new Error("D1 unavailable"))
    const raw = body()
    await expect(handleBillingWebhook(db, stripe, env, raw, signature(raw))).rejects.toThrow("D1 unavailable")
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
    vi.spyOn(stripe.customers, "retrieve").mockResolvedValue({ id: "cus_owner", livemode: false, metadata: { alook_user_id: "owner", alook_attempt_id: "attempt" } } as unknown as Stripe.Response<Stripe.Customer>)
    mocked.getBilling.mockResolvedValue({ userId: "owner", customerId: null, checkoutAttempt: { id: "attempt" }, revision: 1 })
    mocked.getEffectivePlan.mockResolvedValue({ isFounder: false })
    mocked.updateBilling.mockResolvedValue({ userId: "owner", customerId: "cus_owner", revision: 2 })
    const raw = body()
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.updateBilling).toHaveBeenCalledWith(db, expect.objectContaining({ revision: 1 }), { customerId: "cus_owner" })
    expect(mocked.reconcileBilling).toHaveBeenCalledWith(db, stripe, env, "owner")
  })
  it("does not adopt a foreign or obsolete attempt's customer", async () => {
    mocked.getBillingByCustomer.mockResolvedValue(null)
    vi.spyOn(stripe.customers, "retrieve").mockResolvedValue({ id: "cus_owner", livemode: false, metadata: { alook_user_id: "owner", alook_attempt_id: "old" } } as unknown as Stripe.Response<Stripe.Customer>)
    mocked.getBilling.mockResolvedValue({ userId: "owner", customerId: null, checkoutAttempt: { id: "new" } })
    const raw = body()
    await handleBillingWebhook(db, stripe, env, raw, signature(raw))
    expect(mocked.updateBilling).not.toHaveBeenCalled()
    expect(mocked.reconcileBilling).not.toHaveBeenCalled()
  })
})

it("ignores a validly signed unrelated event without looking up billing", async () => {
  const raw = JSON.stringify({ ...JSON.parse(body()), type: "payment_intent.succeeded" })
  await handleBillingWebhook(db, stripe, env, raw, signature(raw))
  expect(mocked.getBillingByCustomer).not.toHaveBeenCalled()
  expect(mocked.reconcileBilling).not.toHaveBeenCalled()
})
