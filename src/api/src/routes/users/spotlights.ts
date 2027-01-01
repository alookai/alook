import { createLogger, readBoundedTextRequest } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import {
  FEATURE_SPOTLIGHT_ID_RE,
  isFeatureSpotlightDismissAction,
  type FeatureSpotlightDismissAction,
} from "@alook/shared/feature-spotlight"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireHumanAuth } from "../../middleware/auth"
import { handleRouteInternalError } from "../../middleware/error-handler"
import { recordAnalyticsEvent } from "../../services/analytics"
import { getDb, getPrimaryDb } from "../../services/db"
import { checkRateLimit } from "../../services/rate-limit"
import type { AppEnv } from "../../types"

const log = createLogger({ service: "api-user-spotlights" })
const MAX_DISMISS_BODY_BYTES = 512

type DismissBodyParseResult =
  | { readonly ok: true; readonly action: FeatureSpotlightDismissAction }
  | {
      readonly ok: false
      readonly status: 400 | 413
      readonly errorCode: "body_too_large" | "invalid_body"
      readonly error: string
    }

function recordUserMetric(
  env: AppEnv["Bindings"],
  name: "spotlight.state_read" | "spotlight.dismiss",
  target: string,
  startedAt: number,
  errorCode?: string,
): void {
  recordAnalyticsEvent(env, {
    kind: "operation",
    name,
    surface: "user_spotlights",
    target,
    outcome: errorCode ? "error" : "ok",
    ...(errorCode ? { errorCode } : {}),
    durationMs: Math.max(0, Date.now() - startedAt),
  })
}

const badBody = (
  error: string,
  status: 400 | 413 = 400,
  errorCode: "body_too_large" | "invalid_body" = "invalid_body",
): DismissBodyParseResult => ({ ok: false, status, errorCode, error })

async function parseDismissActionBody(req: Request): Promise<DismissBodyParseResult> {
  if (req.body === null) return { ok: true, action: "dismissed" }
  const read = await readBoundedTextRequest(req, MAX_DISMISS_BODY_BYTES)
  if (!read.ok) {
    return read.reason === "oversized"
      ? badBody("request body too large", 413, "body_too_large")
      : badBody("invalid request body")
  }
  const trimmed = read.text.trim()
  if (!trimmed) return { ok: true, action: "dismissed" }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed) as unknown
  } catch {
    return badBody("invalid json body")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return badBody("body must be a json object")
  }
  const record = parsed as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== "action") return badBody("unexpected body field")
  }
  if (record.action === undefined) return { ok: true, action: "dismissed" }
  if (!isFeatureSpotlightDismissAction(record.action)) return badBody("invalid dismiss action")
  return { ok: true, action: record.action }
}

export const usersSpotlightsRoutes = new Hono<AppEnv>()
  .get("/me/spotlights", requireHumanAuth(), async (c) => {
    const startedAt = Date.now()
    const auth = c.get("humanAuth")!
    try {
      const db = getDb(c.env.DB)
      const state = await withD1Retry(
        () => queries.communityFeatureSpotlight.getUserSpotlightState(db, auth.userId),
        { route: "users/me/spotlights:get" },
      )
      recordUserMetric(c.env, "spotlight.state_read", "replica", startedAt)
      return c.json(state)
    } catch (err) {
      recordUserMetric(c.env, "spotlight.state_read", "replica", startedAt, "d1_read_error")
      return handleRouteInternalError(c, log, "user_spotlights_state_failed", {}, err)
    }
  })
  .post("/me/spotlights/:spotlightId/dismiss", requireHumanAuth(), async (c) => {
    const startedAt = Date.now()
    const auth = c.get("humanAuth")!
    const spotlightId = c.req.param("spotlightId")
    if (!FEATURE_SPOTLIGHT_ID_RE.test(spotlightId)) {
      recordUserMetric(c.env, "spotlight.dismiss", "dismissed", startedAt, "invalid_id")
      return apiError(c, 400, "invalid_spotlight_id", "invalid spotlight id")
    }

    const rate = await checkRateLimit(c.env, "spotlight:dismiss", auth.userId)
    if (!rate.allowed) {
      recordUserMetric(c.env, "spotlight.dismiss", "dismissed", startedAt, "rate_limited")
      return apiError(c, 429, "rate_limited", "too many requests", undefined, {
        "Retry-After": String(rate.retryAfterSec),
      })
    }

    const parsedBody = await parseDismissActionBody(c.req.raw)
    if (!parsedBody.ok) {
      recordUserMetric(c.env, "spotlight.dismiss", "dismissed", startedAt, parsedBody.errorCode)
      return apiError(c, parsedBody.status, parsedBody.errorCode, parsedBody.error)
    }

    try {
      const db = getPrimaryDb(c.env.DB)
      const existing = await queries.communityFeatureSpotlight.getFeatureSpotlightById(db, spotlightId)
      const publishedMs = existing ? Date.parse(existing.publishedAt) : Number.NaN
      if (!existing || existing.status === "draft" || !Number.isFinite(publishedMs) || publishedMs > Date.now()) {
        recordUserMetric(c.env, "spotlight.dismiss", parsedBody.action, startedAt, "not_found")
        return apiError(c, 404, "spotlight_not_found", "spotlight not found")
      }

      const saved = await queries.communityFeatureSpotlight.upsertUserSpotlightDismissal(db, {
        userId: auth.userId,
        spotlightId,
        action: parsedBody.action,
        dismissedAt: new Date().toISOString(),
      })
      recordUserMetric(c.env, "spotlight.dismiss", saved.action, startedAt)
      return c.json({
        spotlightId: saved.spotlightId,
        action: saved.action,
        dismissedAt: saved.dismissedAt,
      })
    } catch (err) {
      recordUserMetric(c.env, "spotlight.dismiss", parsedBody.action, startedAt, "d1_write_error")
      return handleRouteInternalError(c, log, "user_spotlights_dismiss_failed", {}, err)
    }
  })
