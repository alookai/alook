import { formatFirstTouchClearSetCookie } from "@alook/shared/attribution-validation"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { optionalHumanAuth } from "../middleware/auth"
import {
  API_ANALYTICS_CONSENT_COOKIE,
  API_ANALYTICS_CONSENT_PROOF_COOKIE,
  analyticsConsentCookieValue,
  createAnalyticsConsentProof,
  formatAnalyticsConsentSetCookie,
} from "../services/analytics-consent"
import { getPublicPricing } from "../services/billing/catalog"
import { billingClient, billingFailure } from "../services/billing/client"
import { getDb, getPrimaryDb } from "../services/db"
import type { ApiAnalyticsConsentDecision } from "../services/misc-domain"
import { checkRateLimit } from "../services/rate-limit"
import {
  isProductionMode,
  resolveRateLimitIpKey,
  sameOriginHeaderUrl,
} from "../services/request-security"
import { subscribeResendNewsletter } from "../services/resend-contacts"
import { parseCookieHeader } from "../services/session-auth"
import type { AppEnv } from "../types"

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MAX_EMAIL_LENGTH = 254

type ParsedNewsletterPayload =
  | { kind: "honeypot" }
  | { kind: "valid"; email: string }
  | { kind: "invalid" }

function parseNewsletterBody(value: unknown): ParsedNewsletterPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "invalid" }
  const record = value as Record<string, unknown>
  if (typeof record.website === "string" && record.website.trim().length > 0) {
    return { kind: "honeypot" }
  }
  if (typeof record.email !== "string") return { kind: "invalid" }
  const normalized = record.email.trim().toLowerCase()
  if (!normalized || normalized.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(normalized)) {
    return { kind: "invalid" }
  }
  return { kind: "valid", email: normalized }
}

function noStoreJson(
  body: Record<string, unknown>,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store, max-age=0",
      ...extraHeaders,
    },
  })
}

function parseDecision(value: unknown): ApiAnalyticsConsentDecision | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== "decision") return null
  const decision = (value as { decision?: unknown }).decision
  return decision === "granted" || decision === "denied" ? decision : null
}

export const newsletterRoutes = new Hono<AppEnv>()
  .post("/subscribe", optionalHumanAuth(), async (c) => {
    if (!sameOriginHeaderUrl(c.req.raw)) {
      return noStoreJson({ error: "Forbidden." }, 403)
    }

    const parsed = parseNewsletterBody(await c.req.json().catch(() => null))
    if (parsed.kind === "invalid") {
      return noStoreJson({ error: "Please enter a valid email address." }, 400)
    }
    if (parsed.kind === "honeypot") {
      return noStoreJson({ ok: true, status: "subscribed" }, 200)
    }

    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const rateLimit = await checkRateLimit(c.env, "newsletter:subscribe", ipKey)
    if (!rateLimit.allowed) {
      return noStoreJson(
        { error: "Too many subscription attempts. Please try again later." },
        429,
        { "Retry-After": String(rateLimit.retryAfterSec) },
      )
    }

    const outcome = await subscribeResendNewsletter(c.env, parsed.email)
    if (outcome === "unavailable") {
      return noStoreJson({ error: "Newsletter signup is temporarily unavailable." }, 503)
    }
    if (outcome === "failed") {
      return noStoreJson({ error: "Could not complete subscription. Please try again." }, 502)
    }
    return noStoreJson({ ok: true, status: "subscribed" }, 200)
  })

class PublicPricingRateLimitError extends Error {
  constructor(readonly retryAfterSec: number) {
    super("public pricing rate limited")
  }
}

export const pricingRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    try {
      const pricing = await getPublicPricing(
        getDb(c.env.DB),
        () => billingClient(c.env),
        c.env,
        {
          onCacheMiss: async () => {
            const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
            const rate = await checkRateLimit(c.env, "billing:publicPricing", ipKey)
            if (!rate.allowed) {
              throw new PublicPricingRateLimitError(rate.retryAfterSec)
            }
          },
        },
      )
      return Response.json(pricing, {
        status: 200,
        headers: {
          "Cache-Control": "public, max-age=60, stale-while-revalidate=300",
        },
      })
    } catch (error) {
      if (error instanceof PublicPricingRateLimitError) {
        return noStoreJson(
          { error: "Too many pricing requests. Please try again later." },
          429,
          { "Retry-After": String(error.retryAfterSec) },
        )
      }
      return billingFailure(error, "public_pricing")
    }
  })

export const privacyRoutes = new Hono<AppEnv>()
  .post("/analytics-consent", optionalHumanAuth(), async (c) => {
    const origin = sameOriginHeaderUrl(c.req.raw)
    if (!origin) {
      return Response.json({ error: "forbidden" }, { status: 403 })
    }
    const decision = parseDecision(await c.req.json().catch(() => null))
    if (!decision) {
      return Response.json({ error: "invalid request body" }, { status: 400 })
    }
    if (!c.env.BETTER_AUTH_SECRET) {
      return Response.json({ error: "temporarily unavailable" }, { status: 503 })
    }
    const cookies = parseCookieHeader(c.req.header("cookie") ?? null)
    const hasSessionCookie = cookies.has("better-auth.session_token")
      || cookies.has("__Secure-better-auth.session_token")
    const auth = c.get("humanAuth")
    if (hasSessionCookie && !auth?.userId) {
      return Response.json({ error: "temporarily unavailable" }, { status: 503 })
    }
    const issuedAtMs = Date.now()
    const sourceVersion = Math.floor(issuedAtMs / 1000)
    if (auth?.userId) {
      await queries.billing.recordAnalyticsConsent(
        getPrimaryDb(c.env.DB),
        auth.userId,
        decision,
        sourceVersion,
      )
    }

    const secure = new URL(c.req.url).protocol === "https:" || isProductionMode(c.env)
    const proof = await createAnalyticsConsentProof(decision, c.env.BETTER_AUTH_SECRET, issuedAtMs)
    const headers = new Headers({
      "Content-Type": "application/json",
      "Cache-Control": "no-store, max-age=0",
    })
    headers.append(
      "Set-Cookie",
      formatAnalyticsConsentSetCookie(
        API_ANALYTICS_CONSENT_COOKIE,
        analyticsConsentCookieValue(decision),
        { secure },
      ),
    )
    headers.append(
      "Set-Cookie",
      formatAnalyticsConsentSetCookie(
        API_ANALYTICS_CONSENT_PROOF_COOKIE,
        proof,
        { secure, httpOnly: true },
      ),
    )
    if (decision === "denied") {
      headers.append("Set-Cookie", formatFirstTouchClearSetCookie(secure))
    }
    return new Response(JSON.stringify({ decision }), { status: 200, headers })
  })
