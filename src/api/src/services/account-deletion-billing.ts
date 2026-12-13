import { queries, type Database } from "@alook/shared"

const STRIPE_API_BASE = "https://api.stripe.com/v1"
const STRIPE_API_VERSION = "2026-08-26.dahlia"
const STRIPE_TIMEOUT_MS = 20_000
const STRIPE_MAX_RETRIES = 2
const TERMINAL_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired"])

export class ApiBillingError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 409,
  ) {
    super(code)
  }
}

export interface ApiStripeEnv {
  STRIPE_SECRET_KEY?: string
}

interface StripeCustomerObj {
  id: string
  deleted?: boolean
  livemode?: boolean
  metadata?: Record<string, string | undefined>
}

interface StripeCheckoutSessionObj {
  id: string
  status: string | null
  livemode: boolean
  customer: string | { id: string } | null
  metadata?: Record<string, string | undefined>
}

interface StripeSubscriptionObj {
  id: string
  status: string
  livemode: boolean
  customer: string | { id: string } | null
  metadata?: Record<string, string | undefined>
}

interface StripeListResponse<T> {
  data: T[]
  has_more: boolean
}

function stripeId(value: string | { id: string } | null | undefined): string | null {
  return typeof value === "string" ? value : (value?.id ?? null)
}

function assertStripeMode(secretKey: string, obj: { livemode?: boolean }): void {
  const live = /^(sk|rk)_live_/.test(secretKey)
  if (obj.livemode !== live) {
    throw new ApiBillingError("BILLING_ENVIRONMENT_MISMATCH", 503)
  }
}

class StripeHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryable: boolean,
  ) {
    super(message)
  }
}

async function stripeRequest<T>(
  secretKey: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
): Promise<T> {
  const idempotencyKey = method === "POST" || method === "DELETE" ? crypto.randomUUID() : undefined
  let lastError: unknown
  for (let attempt = 0; attempt <= STRIPE_MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetch(`${STRIPE_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${secretKey}`,
          "Stripe-Version": STRIPE_API_VERSION,
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
      })
      if (response.ok) {
        return (await response.json()) as T
      }
      const retryable = response.status === 429 || response.status >= 500
      if (retryable && attempt < STRIPE_MAX_RETRIES) {
        await response.body?.cancel().catch(() => {})
        continue
      }
      let stripeMessage: string | undefined
      try {
        const payload = (await response.json()) as { error?: { message?: unknown } }
        if (typeof payload?.error?.message === "string" && payload.error.message.trim()) {
          stripeMessage = payload.error.message.trim()
        }
      } catch {
        await response.body?.cancel().catch(() => {})
      }
      const message = stripeMessage
        ? `Stripe ${method} ${path} returned ${response.status}: ${stripeMessage}`
        : `Stripe ${method} ${path} returned ${response.status}`
      throw new StripeHttpError(message, response.status, retryable)
    } catch (error) {
      if (error instanceof StripeHttpError && !error.retryable) {
        throw error
      }
      lastError = error
      if (attempt < STRIPE_MAX_RETRIES) {
        continue
      }
      throw lastError
    }
  }
  throw lastError
}

async function findCheckoutSessionForAttempt(
  secretKey: string,
  row: queries.billing.BillingRow,
): Promise<StripeCheckoutSessionObj | null> {
  const attempt = row.checkoutAttempt
  if (!attempt || !row.customerId) return null
  if (attempt.sessionId) {
    const session = await stripeRequest<StripeCheckoutSessionObj>(
      secretKey,
      "GET",
      `/checkout/sessions/${encodeURIComponent(attempt.sessionId)}`,
    )
    assertStripeMode(secretKey, session)
    if (
      stripeId(session.customer) !== row.customerId
      || session.metadata?.alook_attempt_id !== attempt.id
    ) {
      throw new ApiBillingError("BILLING_CHECKOUT_MISMATCH", 503)
    }
    return session
  }

  let startingAfter: string | undefined
  while (true) {
    const params = new URLSearchParams({ customer: row.customerId, limit: "100" })
    if (startingAfter) params.set("starting_after", startingAfter)
    const page = await stripeRequest<StripeListResponse<StripeCheckoutSessionObj>>(
      secretKey,
      "GET",
      `/checkout/sessions?${params.toString()}`,
    )
    for (const session of page.data) {
      if (session.metadata?.alook_attempt_id !== attempt.id) continue
      assertStripeMode(secretKey, session)
      return session
    }
    if (!page.has_more || page.data.length === 0) break
    startingAfter = page.data[page.data.length - 1]!.id
  }
  return null
}

async function findCurrentSubscription(
  secretKey: string,
  row: queries.billing.BillingRow,
): Promise<StripeSubscriptionObj | null> {
  if (!row.customerId) return null
  const customer = await stripeRequest<StripeCustomerObj>(
    secretKey,
    "GET",
    `/customers/${encodeURIComponent(row.customerId)}`,
  )
  if (customer.deleted) {
    if (!row.subscriptionId) return null
    const canceled = await stripeRequest<StripeSubscriptionObj>(
      secretKey,
      "GET",
      `/subscriptions/${encodeURIComponent(row.subscriptionId)}`,
    )
    assertStripeMode(secretKey, canceled)
    if (
      stripeId(canceled.customer) !== row.customerId
      || canceled.metadata?.alook_user_id !== row.userId
      || !TERMINAL_STATUSES.has(canceled.status)
    ) {
      throw new ApiBillingError("BILLING_CUSTOMER_UNAVAILABLE", 503)
    }
    return canceled
  }
  assertStripeMode(secretKey, customer)
  if (customer.metadata?.alook_user_id !== row.userId) {
    throw new ApiBillingError("BILLING_CUSTOMER_MISMATCH", 503)
  }

  const candidates: StripeSubscriptionObj[] = []
  let startingAfter: string | undefined
  while (true) {
    const params = new URLSearchParams({
      customer: row.customerId,
      status: "all",
      limit: "100",
    })
    if (startingAfter) params.set("starting_after", startingAfter)
    const page = await stripeRequest<StripeListResponse<StripeSubscriptionObj>>(
      secretKey,
      "GET",
      `/subscriptions?${params.toString()}`,
    )
    for (const subscription of page.data) {
      if (
        subscription.metadata?.alook_user_id !== row.userId
        || ["canceled", "incomplete_expired"].includes(subscription.status)
      ) {
        continue
      }
      assertStripeMode(secretKey, subscription)
      candidates.push(subscription)
      if (candidates.length > 1) {
        throw new ApiBillingError("BILLING_MULTIPLE_SUBSCRIPTIONS", 503)
      }
    }
    if (!page.has_more || page.data.length === 0) break
    startingAfter = page.data[page.data.length - 1]!.id
  }

  const id = candidates[0]?.id ?? row.subscriptionId
  if (!id) return null
  const subscription = await stripeRequest<StripeSubscriptionObj>(
    secretKey,
    "GET",
    `/subscriptions/${encodeURIComponent(id)}`,
  )
  assertStripeMode(secretKey, subscription)
  if (
    stripeId(subscription.customer) !== row.customerId
    || subscription.metadata?.alook_user_id !== row.userId
  ) {
    throw new ApiBillingError("BILLING_SUBSCRIPTION_MISMATCH", 503)
  }
  return subscription
}

export async function closeAccountBilling(
  db: Database,
  env: ApiStripeEnv,
  userId: string,
): Promise<void> {
  const row = await queries.billing.getBilling(db, userId)
  if (!row) return
  if (!row.customerId && !row.checkoutAttempt) return

  const secretKey = env.STRIPE_SECRET_KEY
  if (!secretKey) throw new ApiBillingError("BILLING_UNAVAILABLE", 503)

  const session = await findCheckoutSessionForAttempt(secretKey, row)
  if (session?.status === "open") {
    await stripeRequest<StripeCheckoutSessionObj>(
      secretKey,
      "POST",
      `/checkout/sessions/${encodeURIComponent(session.id)}/expire`,
    )
  } else if (
    !session
    && row.checkoutAttempt
    && Date.now() / 1000 < row.checkoutAttempt.startedAt + 24 * 3600
  ) {
    throw new ApiBillingError("BILLING_CHECKOUT_UNRESOLVED", 503)
  }

  const subscription = await findCurrentSubscription(secretKey, row)
  if (subscription && !["canceled", "incomplete_expired"].includes(subscription.status)) {
    await stripeRequest<StripeSubscriptionObj>(
      secretKey,
      "DELETE",
      `/subscriptions/${encodeURIComponent(subscription.id)}`,
    )
  }
}
