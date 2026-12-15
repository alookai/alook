import Stripe from "stripe"

export class BillingError extends Error {
  constructor(public readonly code: string, public readonly status = 409) {
    super(code)
  }
}

export function billingClient(env: Env) {
  if (!env.STRIPE_SECRET_KEY) throw new BillingError("BILLING_UNAVAILABLE", 503)
  return new Stripe(env.STRIPE_SECRET_KEY, {
    apiVersion: "2026-08-26.dahlia",
    httpClient: Stripe.createFetchHttpClient(),
    maxNetworkRetries: 2,
    timeout: 20_000,
  })
}

export function assertStripeMode(env: Env, object: { livemode: boolean }) {
  const live = /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? "")
  if (object.livemode !== live) throw new BillingError("BILLING_ENVIRONMENT_MISMATCH", 503)
}

export function billingOrigin(env: Env) {
  const url = new URL(env.STRIPE_RETURN_ORIGIN ?? env.BETTER_AUTH_URL)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new BillingError("BILLING_UNAVAILABLE", 503)
  }
  return url.origin
}

export function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id ?? null
}
