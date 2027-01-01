import { BillingCheckoutRequestSchema, BillingPortalRequestSchema, BillingRedirectResponseSchema, BillingSummarySchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { optionalHumanAuth, requireCookieHumanAuth } from "../middleware/auth"
import { recordAnalyticsEvent } from "../services/analytics"
import { readCheckoutAnalyticsConsent } from "../services/analytics-consent"
import {
  ApiBillingError,
  billingClient,
  billingErrorResponse,
  billingFailure,
  billingResponse,
} from "../services/billing/client"
import {
  cancelScheduledChange,
  createCheckout,
  createPortal,
  getBillingSummary,
} from "../services/billing/service"
import { getPrimaryDb } from "../services/db"
import type { AppEnv } from "../types"

export const billingRoutes = new Hono<AppEnv>()
  .get("/", optionalHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")
    if (c.req.raw.headers.has("Authorization") || !auth?.userId || auth.user.isBot) {
      return billingErrorResponse(401, "unauthorized", "Unauthorized")
    }
    try {
      const db = getPrimaryDb(c.env.DB)
      const owner = await queries.user.getUserInternal(db, auth.userId)
      if (!owner || owner.isBot || owner.deletedAt !== null) {
        return billingErrorResponse(401, "unauthorized", "Unauthorized")
      }
      const summary = await getBillingSummary(db, () => billingClient(c.env), c.env, auth.userId)
      return billingResponse(BillingSummarySchema.parse(summary))
    } catch (error) {
      return billingFailure(error, "summary")
    }
  })
  .post("/checkout", requireCookieHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const startedAt = Date.now()
    const parsed = BillingCheckoutRequestSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return billingErrorResponse(400, "billing_request_invalid", "Invalid billing request")
    }
    try {
      const db = getPrimaryDb(c.env.DB)
      const consent = await readCheckoutAnalyticsConsent(
        c.req.raw.headers.get("cookie") ?? "",
        c.env.BETTER_AUTH_SECRET,
      )
      const persistedConsent = consent.decision && consent.sourceVersion
        ? await queries.billing.recordAnalyticsConsent(db, auth.userId, consent.decision, consent.sourceVersion)
        : null
      const analytics = consent.identity && persistedConsent?.decision === "granted"
        ? { ...consent.identity, consentRevision: persistedConsent.revision }
        : undefined
      const analyticsSkipReason = consent.decision === "granted" && persistedConsent?.decision === "denied"
        ? "stale_consent_proof" as const
        : undefined
      const result = await createCheckout(
        db,
        billingClient(c.env),
        c.env,
        auth.userId,
        auth.email,
        parsed.data.priceId,
        parsed.data.founderAcknowledged,
        analytics,
        analyticsSkipReason,
      )
      const response = BillingRedirectResponseSchema.parse(result)
      recordAnalyticsEvent(c.env, { kind: "operation", name: "checkout.start", actorId: auth.userId, surface: "billing", outcome: "ok", durationMs: Date.now() - startedAt })
      return billingResponse(response)
    } catch (error) {
      recordAnalyticsEvent(c.env, { kind: "operation", name: "checkout.start", actorId: auth.userId, surface: "billing", outcome: "error", errorCode: error instanceof ApiBillingError ? error.code.toLowerCase() : "billing_unavailable", durationMs: Date.now() - startedAt })
      return billingFailure(error, "checkout")
    }
  })
  .post("/portal", requireCookieHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const text = await c.req.text()
    let body: unknown = {}
    try {
      if (text.trim()) body = JSON.parse(text)
    } catch {
      body = null
    }
    const parsed = BillingPortalRequestSchema.safeParse(body)
    if (!parsed.success) {
      return billingErrorResponse(400, "billing_request_invalid", "Invalid billing request")
    }
    try {
      const result = await createPortal(
        getPrimaryDb(c.env.DB),
        billingClient(c.env),
        c.env,
        auth.userId,
        parsed.data.priceId,
      )
      return billingResponse(BillingRedirectResponseSchema.parse(result))
    } catch (error) {
      return billingFailure(error, "portal")
    }
  })
  .post("/cancel-change", requireCookieHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const text = await c.req.text()
    if (text.trim()) {
      try {
        const body = JSON.parse(text)
        if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).length) {
          return billingErrorResponse(400, "billing_request_invalid", "Invalid billing request")
        }
      } catch {
        return billingErrorResponse(400, "billing_request_invalid", "Invalid billing request")
      }
    }
    try {
      const result = await cancelScheduledChange(
        getPrimaryDb(c.env.DB),
        billingClient(c.env),
        c.env,
        auth.userId,
      )
      return billingResponse(BillingSummarySchema.parse(result))
    } catch (error) {
      return billingFailure(error, "cancel-change")
    }
  })
