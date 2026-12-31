import { queries, type Database } from "@alook/shared/db"
import type { BillingSubscription, ResolvedProductPlan } from "@alook/shared"
import type Stripe from "stripe"
import type { ApiEnv } from "../../types"
import { recordAnalyticsEvent } from "../analytics"
import { fanOutBotDeactivation, fanOutMachineDisconnect } from "../bot-fanout"
import { getCatalog } from "./catalog"
import { ApiBillingError, assertStripeMode, stripeId } from "./client"

type Catalog = Awaited<ReturnType<typeof getCatalog>>
export type ApiBillingReconcileResult = "applied" | "verified_already_applied" | "ignored"
type StandingEnv = Pick<ApiEnv, "STRIPE_SECRET_KEY"> & Partial<Pick<ApiEnv, "ANALYTICS">>
type RevocationReason = "revoked_dispute_active" | "revoked_dispute_lost" | "revoked_full_refund"
type PaymentStanding = {
  revoked: boolean
  reason: RevocationReason | null
  hadClearedDispute: boolean
  durationMs: number
}

const terminal = new Set(["canceled", "unpaid", "incomplete_expired"])
const CLEARED_DISPUTE_STATUSES = new Set(["won", "warning_closed", "prevented"])

export async function currentSubscription(
  stripe: Stripe,
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
  row: queries.billing.BillingRow,
) {
  if (!row.customerId) return null
  const customer = await stripe.customers.retrieve(row.customerId)
  if (customer.deleted) {
    if (!row.subscriptionId) return null
    const canceled = await stripe.subscriptions.retrieve(row.subscriptionId, {
      expand: ["latest_invoice", "schedule"],
    })
    assertStripeMode(env, canceled)
    if (
      stripeId(canceled.customer) !== row.customerId
      || canceled.metadata.alook_user_id !== row.userId
      || !terminal.has(canceled.status)
    ) {
      throw new ApiBillingError("BILLING_CUSTOMER_UNAVAILABLE", 503)
    }
    return canceled
  }
  assertStripeMode(env, customer)
  if (customer.metadata.alook_user_id !== row.userId) {
    throw new ApiBillingError("BILLING_CUSTOMER_MISMATCH", 503)
  }
  const candidates: Stripe.Subscription[] = []
  for await (const subscription of stripe.subscriptions.list({
    customer: row.customerId,
    status: "all",
    limit: 100,
  })) {
    if (
      subscription.metadata.alook_user_id !== row.userId
      || ["canceled", "incomplete_expired"].includes(subscription.status)
    ) {
      continue
    }
    assertStripeMode(env, subscription)
    candidates.push(subscription)
    if (candidates.length > 1) throw new ApiBillingError("BILLING_MULTIPLE_SUBSCRIPTIONS", 503)
  }
  const id = candidates[0]?.id ?? row.subscriptionId
  if (!id) return null
  const subscription = await stripe.subscriptions.retrieve(id, {
    expand: ["latest_invoice", "schedule"],
  })
  assertStripeMode(env, subscription)
  if (
    stripeId(subscription.customer) !== row.customerId
    || subscription.metadata.alook_user_id !== row.userId
  ) {
    throw new ApiBillingError("BILLING_SUBSCRIPTION_MISMATCH", 503)
  }
  return subscription
}

function paidLineFor(
  subscription: Stripe.Subscription,
  paidInvoice: Stripe.Invoice | null,
  catalog: Catalog,
) {
  const invoiceLines = paidInvoice?.status === "paid"
    ? paidInvoice.lines.data.filter(
        (line) =>
          stripeId(line.parent?.subscription_item_details?.subscription ?? line.subscription) === subscription.id
          && line.amount >= 0,
      )
    : []
  return (
    invoiceLines.find((line) => stripeId(line.pricing?.price_details?.price) === subscription.items.data[0]?.price.id)
    ?? invoiceLines.find((line) => catalog.some((entry) => entry.priceId === stripeId(line.pricing?.price_details?.price)))
  )
}

function projectSubscription(
  subscription: Stripe.Subscription | null,
  paidInvoice: Stripe.Invoice | null,
  catalog: Catalog,
  free: ResolvedProductPlan,
  previousPaidPrice: Stripe.Price | null,
  paymentRevoked: boolean,
): { plan: ResolvedProductPlan; subscription: BillingSubscription | null } {
  if (!subscription || ["canceled", "incomplete_expired"].includes(subscription.status)) {
    return { plan: free, subscription: null }
  }
  const item = subscription.items.data[0]
  if (!item || subscription.items.data.length !== 1 || item.quantity !== 1) {
    throw new ApiBillingError("BILLING_SUBSCRIPTION_UNSUPPORTED", 503)
  }
  const current = catalog.find((entry) => entry.priceId === item.price.id)
  if (!current) throw new ApiBillingError("BILLING_PRICE_UNAVAILABLE", 503)
  const asPlan = (entry: Catalog[number]) => ({ id: entry.planId, displayName: entry.displayName })
  const latest = typeof subscription.latest_invoice === "object" ? subscription.latest_invoice : null
  const paidLine = paidLineFor(subscription, paidInvoice, catalog)
  const paid = catalog.find((entry) => entry.priceId === stripeId(paidLine?.pricing?.price_details?.price))
  let plan = free
  if (
    !paymentRevoked
    && !terminal.has(subscription.status)
    && ["active", "past_due"].includes(subscription.status)
    && paid
  ) {
    plan = asPlan(paid)
    const cycleDowngrade =
      latest?.billing_reason === "subscription_cycle"
      && !subscription.pending_update
      && previousPaidPrice?.id === paid.priceId
      && previousPaidPrice.currency === item.price.currency
      && previousPaidPrice.recurring?.interval === item.price.recurring?.interval
      && previousPaidPrice.recurring?.interval_count === item.price.recurring?.interval_count
      && previousPaidPrice.unit_amount !== null
      && item.price.unit_amount !== null
      && item.price.unit_amount < previousPaidPrice.unit_amount
    if (paid.priceId === current.priceId || cycleDowngrade) {
      plan = asPlan(current)
    }
  }
  const schedule = typeof subscription.schedule === "object" ? subscription.schedule : null
  const next = schedule?.status === "active" && schedule.current_phase
    ? schedule.phases.find((phase) => phase.start_date >= schedule.current_phase!.end_date)
    : undefined
  const nextMapping = next?.items.length === 1
    ? catalog.find((entry) => entry.priceId === stripeId(next.items[0].price))
    : undefined
  return {
    plan,
    subscription: {
      plan: asPlan(current),
      status: subscription.status,
      currentPeriodEnd: item.current_period_end ? new Date(item.current_period_end * 1000).toISOString() : null,
      cancelAt: subscription.cancel_at != null
        ? new Date(subscription.cancel_at * 1000).toISOString()
        : subscription.cancel_at_period_end && item.current_period_end
          ? new Date(item.current_period_end * 1000).toISOString()
          : null,
      scheduledChange:
        next
        && nextMapping
        && nextMapping.planId !== current.planId
        && (!subscription.cancel_at || subscription.cancel_at > next.start_date)
          ? { plan: asPlan(nextMapping), effectiveAt: new Date(next.start_date * 1000).toISOString() }
          : null,
    },
  }
}

async function paidInvoiceFor(stripe: Stripe, subscription: Stripe.Subscription) {
  const latest = typeof subscription.latest_invoice === "object" ? subscription.latest_invoice : null
  if (latest?.status === "paid") return latest
  const invoices = await stripe.invoices.list({ subscription: subscription.id, status: "paid", limit: 1 })
  return invoices.data[0] ?? null
}

function recordStandingError(
  env: Partial<Pick<ApiEnv, "ANALYTICS">>,
  userId: string,
  errorCode: string,
  startedAt: number,
) {
  recordAnalyticsEvent(env, {
    kind: "operation",
    name: "billing.entitlement_standing",
    actorId: userId,
    surface: "billing",
    target: "standing_check",
    outcome: "error",
    errorCode,
    durationMs: Date.now() - startedAt,
  })
}

function assertStandingStripeMode(
  env: StandingEnv,
  userId: string,
  startedAt: number,
  object: { livemode?: boolean },
) {
  try {
    assertStripeMode(env, object)
  } catch (error) {
    recordStandingError(env, userId, "env_mismatch", startedAt)
    throw error
  }
}

async function runStandingStep<T>(
  env: StandingEnv,
  userId: string,
  errorCode: string,
  startedAt: number,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (!(error instanceof ApiBillingError)) {
      recordStandingError(env, userId, errorCode, startedAt)
    }
    throw error
  }
}

async function collectStandingList<T extends { livemode?: boolean }>(
  env: StandingEnv,
  userId: string,
  errorCode: string,
  startedAt: number,
  iterable: AsyncIterable<T>,
): Promise<T[]> {
  return runStandingStep(env, userId, errorCode, startedAt, async () => {
    const items: T[] = []
    for await (const item of iterable) {
      assertStandingStripeMode(env, userId, startedAt, item)
      items.push(item)
    }
    return items
  })
}

async function resolveExpandedObject<T extends { livemode?: boolean }>(
  env: StandingEnv,
  userId: string,
  errorCode: string,
  startedAt: number,
  value: string | T | null | undefined,
  retrieve: (id: string) => Promise<T>,
): Promise<T | null> {
  if (!value) return null
  if (typeof value === "object") {
    assertStandingStripeMode(env, userId, startedAt, value)
    return value
  }
  return runStandingStep(env, userId, errorCode, startedAt, async () => {
    const loaded = await retrieve(value)
    assertStandingStripeMode(env, userId, startedAt, loaded)
    return loaded
  })
}

async function resolveChargeForInvoicePayment(
  stripe: Stripe,
  env: StandingEnv,
  userId: string,
  invoicePayment: Stripe.InvoicePayment,
  startedAt: number,
): Promise<Stripe.Charge | null> {
  const { payment } = invoicePayment
  if (payment.type === "charge") {
    return resolveExpandedObject(env, userId, "charge_retrieve_failed", startedAt, payment.charge, (id) =>
      stripe.charges.retrieve(id),
    )
  }
  if (payment.type === "payment_intent") {
    const paymentIntent = await resolveExpandedObject(
      env,
      userId,
      "payment_intent_retrieve_failed",
      startedAt,
      payment.payment_intent,
      (id) => stripe.paymentIntents.retrieve(id, { expand: ["latest_charge"] }),
    )
    return resolveExpandedObject(
      env,
      userId,
      "charge_retrieve_failed",
      startedAt,
      paymentIntent?.latest_charge,
      (id) => stripe.charges.retrieve(id),
    )
  }
  return null
}

async function resolvePaymentStanding(
  stripe: Stripe,
  env: StandingEnv,
  userId: string,
  customerId: string,
  subscription: Stripe.Subscription,
  paidInvoice: Stripe.Invoice,
): Promise<PaymentStanding> {
  const startedAt = Date.now()
  const [paidInvoicePayments, subscriptionCharges] = await Promise.all([
    paidInvoice.amount_paid > 0
      ? collectStandingList(
          env,
          userId,
          "invoice_payments_failed",
          startedAt,
          stripe.invoicePayments.list({
            invoice: paidInvoice.id,
            status: "paid",
            limit: 100,
            expand: ["data.payment.payment_intent.latest_charge", "data.payment.charge"],
          }),
        )
      : Promise.resolve<Stripe.InvoicePayment[]>([]),
    collectStandingList(
      env,
      userId,
      "charges_list_failed",
      startedAt,
      stripe.charges.list({
        customer: customerId,
        created: { gte: subscription.created },
        limit: 100,
      }),
    ),
  ])

  const invoiceCharges = new Map<string, Stripe.Charge>()
  for (const invoicePayment of paidInvoicePayments) {
    const charge = await resolveChargeForInvoicePayment(
      stripe,
      env,
      userId,
      invoicePayment,
      startedAt,
    )
    if (!charge) continue
    if (charge.customer && stripeId(charge.customer) !== customerId) {
      recordStandingError(env, userId, "customer_mismatch", startedAt)
      throw new ApiBillingError("BILLING_CUSTOMER_MISMATCH", 503)
    }
    invoiceCharges.set(charge.id, charge)
  }

  const latestCharges = [...invoiceCharges.values()]
  const fullyRefunded =
    paidInvoice.amount_paid > 0
    && latestCharges.length > 0
    && latestCharges.every((charge) => charge.refunded === true)

  const disputedChargeIds = new Set<string>()
  for (const charge of [...latestCharges, ...subscriptionCharges]) {
    if (charge.disputed) disputedChargeIds.add(charge.id)
  }

  let hasActive = false
  let hasLost = false
  let hadClearedDispute = false
  for (const chargeId of disputedChargeIds) {
    const disputes = await collectStandingList(
      env,
      userId,
      "disputes_list_failed",
      startedAt,
      stripe.disputes.list({ charge: chargeId, limit: 100 }),
    )
    for (const dispute of disputes) {
      if (CLEARED_DISPUTE_STATUSES.has(dispute.status)) hadClearedDispute = true
      else if (dispute.status === "lost") hasLost = true
      else hasActive = true
    }
  }

  const durationMs = Date.now() - startedAt
  const reason: RevocationReason | null = hasActive
    ? "revoked_dispute_active"
    : hasLost
      ? "revoked_dispute_lost"
      : fullyRefunded
        ? "revoked_full_refund"
        : null
  return { revoked: reason !== null, reason, hadClearedDispute, durationMs }
}

async function acknowledgedFounderSession(
  stripe: Stripe,
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
  row: queries.billing.BillingRow,
  subscription: Stripe.Subscription,
) {
  const attempt = row.checkoutAttempt!
  let session: Stripe.Checkout.Session | null = null
  if (attempt.sessionId) {
    session = await stripe.checkout.sessions.retrieve(attempt.sessionId)
  } else {
    for await (const candidate of stripe.checkout.sessions.list({ customer: row.customerId!, limit: 100 })) {
      if (candidate.metadata?.alook_attempt_id !== attempt.id) continue
      if (session) throw new ApiBillingError("BILLING_CHECKOUT_MISMATCH", 503)
      session = candidate
    }
  }
  if (!session) return false
  assertStripeMode(env, session)
  return (
    session.status === "complete"
    && (session.payment_status === "paid" || session.payment_status === "no_payment_required")
    && session.mode === "subscription"
    && stripeId(session.customer) === row.customerId
    && stripeId(session.subscription) === subscription.id
    && session.client_reference_id === row.userId
    && session.metadata?.alook_user_id === row.userId
    && session.metadata?.alook_attempt_id === attempt.id
  )
}

function sameSubscription(left: BillingSubscription | null, right: BillingSubscription | null) {
  if (!left || !right) return left === right
  return (
    left.plan.id === right.plan.id
    && left.plan.displayName === right.plan.displayName
    && left.status === right.status
    && left.currentPeriodEnd === right.currentPeriodEnd
    && left.cancelAt === right.cancelAt
    && left.scheduledChange?.plan.id === right.scheduledChange?.plan.id
    && left.scheduledChange?.plan.displayName === right.scheduledChange?.plan.displayName
    && left.scheduledChange?.effectiveAt === right.scheduledChange?.effectiveAt
  )
}

export async function reconcileBilling(
  db: Database,
  stripe: Stripe,
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY" | "WS_DO_WORKER" | "DEV_WS_DO_URL">
    & Partial<Pick<ApiEnv, "ANALYTICS">>,
  userId: string,
): Promise<ApiBillingReconcileResult> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await queries.billing.getBilling(db, userId)
    const effective = await queries.billing.getEffectivePlan(db, userId)
    if (!row || (effective.isFounder && !row.checkoutAttempt?.founderAcknowledged)) return "ignored"
    const owner = await queries.user.getUserInternal(db, userId)
    if (!owner || owner.deletedAt !== null || owner.isBot) return "ignored"
    const subscription = await currentSubscription(stripe, env, row)
    if (
      effective.isFounder
      && (!subscription
        || !["active", "past_due"].includes(subscription.status)
        || subscription.pending_update
        || subscription.metadata.alook_attempt_id !== row.checkoutAttempt!.id
        || subscription.items.data[0]?.price.id !== row.checkoutAttempt!.priceId)
    ) {
      return "ignored"
    }
    const [catalog, free, paidInvoice] = await Promise.all([
      getCatalog(db),
      queries.billing.getDefaultPlan(db),
      subscription ? paidInvoiceFor(stripe, subscription) : Promise.resolve(null),
    ])
    const previousPriceId = subscription
      ? stripeId(paidLineFor(subscription, paidInvoice, catalog)?.pricing?.price_details?.price)
      : null
    const latest = typeof subscription?.latest_invoice === "object" ? subscription.latest_invoice : null
    const shouldCheckStanding = Boolean(
      subscription
      && row.customerId
      && !terminal.has(subscription.status)
      && ["active", "past_due"].includes(subscription.status)
      && paidInvoice?.status === "paid",
    )
    const [previousPaidPrice, paymentStanding] = await Promise.all([
      previousPriceId
      && previousPriceId !== subscription?.items.data[0]?.price.id
      && latest?.billing_reason === "subscription_cycle"
        ? stripe.prices.retrieve(previousPriceId)
        : Promise.resolve(null),
      shouldCheckStanding
        ? resolvePaymentStanding(stripe, env, userId, row.customerId!, subscription!, paidInvoice!)
        : Promise.resolve(null),
    ])
    if (previousPaidPrice) assertStripeMode(env, previousPaidPrice)
    const projection = projectSubscription(
      subscription,
      paidInvoice,
      catalog,
      free,
      previousPaidPrice,
      paymentStanding?.revoked ?? false,
    )
    if (
      effective.isFounder
      && (paidInvoice?.status !== "paid"
        || stripeId(paidLineFor(subscription!, paidInvoice, catalog)?.pricing?.price_details?.price)
          !== row.checkoutAttempt!.priceId
        || projection.plan.id
          !== catalog.find((entry) => entry.priceId === row.checkoutAttempt!.priceId)?.planId
        || !(await acknowledgedFounderSession(stripe, env, row, subscription!)))
    ) {
      return "ignored"
    }
    const patch = {
      subscriptionId: subscription?.id ?? null,
      subscription: projection.subscription,
      ...(subscription && row.checkoutAttempt && subscription.metadata.alook_attempt_id === row.checkoutAttempt.id
        ? { checkoutAttempt: null }
        : {}),
    }
    const checkoutMatches = !("checkoutAttempt" in patch) || row.checkoutAttempt === patch.checkoutAttempt
    if (
      effective.plan?.id === projection.plan.id
      && row.subscriptionId === patch.subscriptionId
      && sameSubscription(row.subscription, patch.subscription)
      && checkoutMatches
    ) {
      return "verified_already_applied"
    }
    const result = effective.isFounder
      ? await queries.billing.applyBillingPlan(db, row, patch, projection.plan.id, row.checkoutAttempt!.id)
      : await queries.billing.applyBillingPlan(db, row, patch, projection.plan.id)
    if (result.applied) {
      if (paymentStanding?.revoked && paymentStanding.reason && effective.plan?.id !== free.id) {
        recordAnalyticsEvent(env, {
          kind: "operation",
          name: "billing.entitlement_standing",
          actorId: userId,
          surface: "billing",
          target: paymentStanding.reason,
          outcome: "ok",
          durationMs: paymentStanding.durationMs,
        })
      } else if (
        paymentStanding
        && !paymentStanding.revoked
        && subscription
        && row.subscriptionId === subscription.id
        && paymentStanding.hadClearedDispute
        && effective.plan?.id === free.id
        && projection.plan.id !== free.id
      ) {
        recordAnalyticsEvent(env, {
          kind: "operation",
          name: "billing.entitlement_standing",
          actorId: userId,
          surface: "billing",
          target: "restored_standing_clear",
          outcome: "ok",
          durationMs: paymentStanding.durationMs,
        })
      }
      const fanoutDeps = { env, db }
      for (const botId of result.deactivatedBotIds) {
        await fanOutBotDeactivation(fanoutDeps, { ownerId: userId, bot: botId, route: "billing-reconcile" })
      }
      await fanOutMachineDisconnect(fanoutDeps, {
        machines: result.disconnectedMachines ?? [],
        route: "billing-reconcile",
      })
      return "applied"
    }
  }
  throw new ApiBillingError("BILLING_RETRY_REQUIRED", 503)
}
