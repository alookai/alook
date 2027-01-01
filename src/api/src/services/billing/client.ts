import Stripe from "stripe"
import type { ApiEnv } from "../../types"
import { apiErrorResponse } from "../api-error"

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const

export class ApiBillingError extends Error {
  public readonly code: string

  constructor(
    code: string,
    public readonly status = 409,
  ) {
    const normalized = code.toLowerCase()
    super(normalized)
    this.code = normalized
  }
}

export function billingClient(env: Pick<ApiEnv, "STRIPE_SECRET_KEY">) {
  if (!env.STRIPE_SECRET_KEY) throw new ApiBillingError("billing_unavailable", 503)
  return new Stripe(env.STRIPE_SECRET_KEY, {
    apiVersion: "2026-08-26.dahlia",
    httpClient: Stripe.createFetchHttpClient(),
    maxNetworkRetries: 2,
    timeout: 20_000,
  })
}

export function assertStripeMode(
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
  object: { livemode?: boolean },
) {
  const live = /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? "")
  if (object.livemode !== live) throw new ApiBillingError("billing_environment_mismatch", 503)
}

export function billingOrigin(env: Pick<ApiEnv, "STRIPE_RETURN_ORIGIN" | "BETTER_AUTH_URL">) {
  const rawOrigin = env.STRIPE_RETURN_ORIGIN ?? env.BETTER_AUTH_URL
  if (!rawOrigin) throw new ApiBillingError("billing_unavailable", 503)
  const url = new URL(rawOrigin)
  if (
    url.protocol !== "https:"
    && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  ) {
    throw new ApiBillingError("billing_unavailable", 503)
  }
  return url.origin
}

export function billingResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: NO_STORE_HEADERS })
}

export function billingErrorResponse(status: number, code: string, message: string): Response {
  return apiErrorResponse(status, code.toLowerCase(), message, undefined, NO_STORE_HEADERS)
}

export function billingFailure(error: unknown, operation = "billing"): Response {
  if (!(error instanceof ApiBillingError)) {
    const detail = error as {
      name?: string
      type?: string
      code?: string
      requestId?: string
      statusCode?: number
      cause?: { code?: string; name?: string }
    } | null
    console.error("billing_request_failed", {
      operation,
      name: detail?.name,
      type: detail?.type,
      code: detail?.code,
      status: detail?.statusCode,
      requestId: detail?.requestId,
      causeName: detail?.cause?.name,
      causeCode: detail?.cause?.code,
    })
  }
  return error instanceof ApiBillingError
    ? billingErrorResponse(error.status, error.code, error.message)
    : billingErrorResponse(503, "billing_unavailable", "Billing unavailable")
}

export function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id ?? null
}
