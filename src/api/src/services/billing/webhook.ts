import { queries, type Database } from "@alook/shared/db"
import Stripe from "stripe"
import type { ApiEnv } from "../../types"
import { recordAnalyticsEvent } from "../analytics"
import { ApiBillingError, assertStripeMode, stripeId } from "./client"
import { deliverInvoicePurchase } from "./purchase-analytics"
import { reconcileBilling } from "./reconcile"

type WebhookEnv = Pick<
  ApiEnv,
  "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET" | "GA4_API_SECRET" | "WS_DO_WORKER" | "DEV_WS_DO_URL"
> & Partial<Pick<ApiEnv, "ANALYTICS">>

type WebhookTarget =
  | "dispute_created"
  | "dispute_updated"
  | "dispute_closed"
  | "dispute_funds"
  | "charge_refunded"
  | "subscription"
  | "invoice"
  | "checkout"
  | "schedule"

function webhookTargetFor(type: string): WebhookTarget | null {
  if (type === "charge.dispute.created") return "dispute_created"
  if (type === "charge.dispute.updated") return "dispute_updated"
  if (type === "charge.dispute.closed") return "dispute_closed"
  if (type === "charge.dispute.funds_withdrawn" || type === "charge.dispute.funds_reinstated") {
    return "dispute_funds"
  }
  if (type === "charge.refunded") return "charge_refunded"
  if (type.startsWith("customer.subscription.")) return "subscription"
  if (type.startsWith("invoice.")) return "invoice"
  if (type.startsWith("checkout.session.")) return "checkout"
  if (type.startsWith("subscription_schedule.")) return "schedule"
  return null
}

function recordWebhookMetric(
  env: Partial<Pick<ApiEnv, "ANALYTICS">>,
  input: {
    target?: WebhookTarget
    actorId?: string
    outcome: "ok" | "error"
    errorCode?: string
    startedAt: number
  },
) {
  recordAnalyticsEvent(env, {
    kind: "operation",
    name: "billing.webhook",
    surface: "billing",
    ...(input.target ? { target: input.target } : {}),
    ...(input.actorId ? { actorId: input.actorId } : {}),
    outcome: input.outcome,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    durationMs: Date.now() - input.startedAt,
  })
}

function webhookErrorCode(error: unknown, fallback: string): string {
  if (error instanceof ApiBillingError) {
    const code = error.code.toLowerCase()
    if (code === "billing_environment_mismatch") return "env_mismatch"
    if (code === "billing_retry_required") return "retry_required"
    if (code === "billing_unavailable") return "billing_unavailable"
  }
  return fallback
}

async function customerFromRef<
  T extends { livemode?: boolean; customer: string | { id: string } | null },
>(
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
  value: string | T | null | undefined,
  retrieve: (id: string) => Promise<T>,
): Promise<string | null> {
  if (!value) return null
  const loaded = typeof value === "object" ? value : await retrieve(value)
  assertStripeMode(env, loaded)
  return stripeId(loaded.customer)
}

async function resolveWebhookCustomerId(
  stripe: Stripe,
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
  event: Stripe.Event,
): Promise<string | null> {
  if (event.type.startsWith("charge.dispute.")) {
    const dispute = event.data.object as Stripe.Dispute
    const fromCharge = await customerFromRef(env, dispute.charge, (id) =>
      stripe.charges.retrieve(id),
    )
    if (fromCharge) return fromCharge
    return customerFromRef(env, dispute.payment_intent, (id) =>
      stripe.paymentIntents.retrieve(id),
    )
  }
  const object = event.data.object as unknown as { customer?: string | { id: string } | null }
  return stripeId(object.customer)
}

export async function handleBillingWebhook(
  db: Database,
  stripe: Stripe,
  env: WebhookEnv,
  raw: string,
  signature: string | null,
) {
  const startedAt = Date.now()
  if (!env.STRIPE_WEBHOOK_SECRET) {
    recordWebhookMetric(env, { outcome: "error", errorCode: "billing_unavailable", startedAt })
    throw new ApiBillingError("billing_unavailable", 503)
  }
  if (!signature) {
    recordWebhookMetric(env, { outcome: "error", errorCode: "signature_invalid", startedAt })
    throw new ApiBillingError("billing_signature_invalid", 400)
  }
  let event: Stripe.Event
  try {
    event = await stripe.webhooks.constructEventAsync(
      raw,
      signature,
      env.STRIPE_WEBHOOK_SECRET,
      undefined,
      Stripe.createSubtleCryptoProvider(),
    )
  } catch {
    recordWebhookMetric(env, { outcome: "error", errorCode: "signature_invalid", startedAt })
    throw new ApiBillingError("billing_signature_invalid", 400)
  }
  const target = webhookTargetFor(event.type)
  try {
    assertStripeMode(env, event)
  } catch (error) {
    recordWebhookMetric(env, {
      ...(target ? { target } : {}),
      outcome: "error",
      errorCode: "env_mismatch",
      startedAt,
    })
    throw error
  }
  if (!target) return
  if (event.type === "charge.refunded") {
    const charge = event.data.object as Stripe.Charge
    if (!charge.refunded) {
      recordWebhookMetric(env, { target, outcome: "ok", startedAt })
      return
    }
  }
  let customerId: string | null
  try {
    customerId = await resolveWebhookCustomerId(stripe, env, event)
  } catch (error) {
    recordWebhookMetric(env, {
      target,
      outcome: "error",
      errorCode: webhookErrorCode(error, "customer_retrieve_failed"),
      startedAt,
    })
    throw error
  }
  if (!customerId) {
    if (event.type.startsWith("charge.dispute.") || event.type === "charge.refunded") {
      recordWebhookMetric(env, {
        target,
        outcome: "error",
        errorCode: "customer_unresolved",
        startedAt,
      })
    }
    return
  }
  let row = await queries.billing.getBillingByCustomer(db, customerId)
  if (!row) {
    let customer: Stripe.Customer | Stripe.DeletedCustomer
    try {
      customer = await stripe.customers.retrieve(customerId)
      if (!customer.deleted) assertStripeMode(env, customer)
    } catch (error) {
      recordWebhookMetric(env, {
        target,
        outcome: "error",
        errorCode: webhookErrorCode(error, "customer_retrieve_failed"),
        startedAt,
      })
      throw error
    }
    if (customer.deleted) return
    const userId = customer.metadata.alook_user_id
    if (!userId) return
    const candidate = await queries.billing.getBilling(db, userId)
    if (
      !candidate
      || candidate.customerId
      || !candidate.checkoutAttempt
      || candidate.checkoutAttempt.id !== customer.metadata.alook_attempt_id
    ) {
      return
    }
    if (
      (await queries.billing.getEffectivePlan(db, userId)).isFounder
      && !candidate.checkoutAttempt.founderAcknowledged
    ) {
      return
    }
    row = await queries.billing.updateBilling(db, candidate, { customerId })
    if (!row) {
      recordWebhookMetric(env, {
        target,
        actorId: userId,
        outcome: "error",
        errorCode: "retry_required",
        startedAt,
      })
      throw new ApiBillingError("billing_retry_required", 503)
    }
  }
  let reconciliation: Awaited<ReturnType<typeof reconcileBilling>>
  try {
    reconciliation = await reconcileBilling(db, stripe, env, row.userId)
  } catch (error) {
    recordWebhookMetric(env, {
      target,
      actorId: row.userId,
      outcome: "error",
      errorCode: webhookErrorCode(error, "reconcile_failed"),
      startedAt,
    })
    throw error
  }
  recordWebhookMetric(env, { target, actorId: row.userId, outcome: "ok", startedAt })
  if (
    event.type === "invoice.paid"
    && (reconciliation === "applied" || reconciliation === "verified_already_applied")
  ) {
    try {
      await deliverInvoicePurchase(db, stripe, env, event.data.object, row.userId)
    } catch {
      console.warn("billing_purchase_analytics_failed", { invoiceId: event.data.object.id })
    }
  }
}
