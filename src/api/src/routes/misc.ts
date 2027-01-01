import {
  BOT_FEEDBACK_BODY_MAX_BYTES,
  BOT_FEEDBACK_MAX_BYTES,
  BotFeedbackSchema,
  DiagnosticReportIdSchema,
  RecordFirstHumanMessageSchema,
  RecordUserAttributionSchema,
  USER_FEEDBACK_BODY_MAX_BYTES,
  USER_FEEDBACK_MAX_BYTES,
  UserFeedbackReplyIdSchema,
  UserFeedbackSchema,
  readBoundedJsonRequest,
  type BotFeedbackInput,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import apiPkg from "../../package.json"
import { apiError } from "../middleware/api-error"
import {
  requireCommunityActor,
  requireCookieHumanAuth,
  requireHumanAuth,
} from "../middleware/auth"
import { getDb, getPrimaryDb } from "../services/db"
import { apiErrorResponse } from "../services/api-error"
import {
  allowedExternalAvatarUrl,
  fetchExternalAvatarImage,
  projectOwnerDiagnosticReport,
  readAnalyticsConsent,
} from "../services/misc-domain"
import { checkRateLimit } from "../services/rate-limit"
import { resolveChannelRefTarget } from "../services/channel-ref-target"
import type { AppEnv } from "../types"
import { requireBotActor, requireHumanActor } from "./route-helpers"

export const channelRefRoutes = new Hono<AppEnv>().get("/", requireHumanAuth(), async (c) => {
  const auth = c.get("humanAuth")!
  const ref = new URL(c.req.raw.url).searchParams.get("ref") ?? ""
  const result = await resolveChannelRefTarget(getDb(c.env.DB), auth.userId, ref)
  if ("error" in result) {
    const code =
      result.error === 400
        ? "invalid_channel_ref"
        : result.error === 403
          ? "forbidden"
          : "channel_ref_not_found"
    const msg =
      result.error === 400
        ? "invalid channel ref"
        : result.error === 403
          ? "forbidden"
          : "not found"
    return apiError(c, result.error, code, msg)
  }
  return c.json(result, 200)
})

export const shareImageRoutes = new Hono<AppEnv>().get(
  "/avatar/:userId",
  requireHumanAuth(),
  async (c) => {
    const userId = c.req.param("userId")
    if (!userId) return apiError(c, 400, "missing_user_id", "missing user id")
    const auth = c.get("humanAuth")!

    const profile = await queries.communityUserProfile.getPublicProfileForViewer(
      getDb(c.env.DB),
      userId,
      auth.userId,
    )
    const source = profile?.image ? allowedExternalAvatarUrl(profile.image) : null
    if (!source) return apiError(c, 404, "external_avatar_not_found", "external avatar not found")

    const fetched = await fetchExternalAvatarImage(source)
    if (!fetched.ok) {
      return apiError(c, fetched.status, "external_avatar_fetch_failed", fetched.error)
    }

    return new Response(fetched.body, {
      status: 200,
      headers: {
        "Content-Type": fetched.type,
        "Content-Length": String(fetched.size),
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    })
  },
)

export const analyticsRoutes = new Hono<AppEnv>().post(
  "/funnel-events",
  requireCookieHumanAuth(),
  async (c) => {
    const auth = c.get("humanAuth")!
    const scope = new URL(c.req.raw.url).searchParams.get("event") ?? "legacy"
    if (scope !== "legacy" && scope !== "invited_human_joined") {
      return apiError(c, 400, "invalid_event_scope", "invalid event scope")
    }

    const events =
      readAnalyticsConsent(c.req.raw.headers.get("cookie") ?? "") === "denied"
        ? []
        : await queries.communityFunnelAnalytics.claimPendingEvents(
            getPrimaryDb(c.env.DB),
            auth.userId,
            scope,
          )
    return Response.json(
      { events },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    )
  },
).post("/attribution", requireCookieHumanAuth(), async (c) => {
  const auth = c.get("humanAuth")!
  const raw = await readBoundedJsonRequest(c.req.raw, 4096)
  if (!raw.ok) {
    const status = raw.reason === "oversized" ? 413 : 400
    const code = raw.reason === "oversized" ? "payload_too_large" : "invalid_attribution_payload"
    return apiError(c, status, code, "invalid attribution payload")
  }
  const parsed = RecordUserAttributionSchema.safeParse(raw.value)
  if (!parsed.success) {
    return apiError(c, 400, "invalid_attribution_payload", "invalid attribution payload")
  }

  const consentDenied = readAnalyticsConsent(c.req.raw.headers.get("cookie") ?? "") === "denied"
  const nowMs = Date.now()
  const firstTouchMs = parsed.data.firstTouchAt ? Date.parse(parsed.data.firstTouchAt) : Number.NaN
  const boundedFirstTouchAt =
    !consentDenied && parsed.data.firstTouchAt && Number.isFinite(firstTouchMs)
    && firstTouchMs <= nowMs + 5 * 60 * 1000 && firstTouchMs >= nowMs - 90 * 24 * 60 * 60 * 1000
      ? parsed.data.firstTouchAt : null

  let result = { updated: false }
  try {
    result = await queries.productAnalytics.enrichUserAttribution(getPrimaryDb(c.env.DB), {
      userId: auth.userId,
      entrySource: parsed.data.entrySource,
      clientType: parsed.data.clientType,
      signupMethod: parsed.data.signupMethod,
      appVersion: apiPkg.version,
      firstLandingPage: consentDenied ? null : (parsed.data.firstLandingPage ?? null),
      firstReferrerHost: consentDenied ? null : (parsed.data.firstReferrerHost ?? null),
      utmSource: consentDenied ? null : (parsed.data.utmSource ?? null),
      utmMedium: consentDenied ? null : (parsed.data.utmMedium ?? null),
      utmCampaign: consentDenied ? null : (parsed.data.utmCampaign ?? null),
      utmContent: consentDenied ? null : (parsed.data.utmContent ?? null),
      utmTerm: consentDenied ? null : (parsed.data.utmTerm ?? null),
      firstTouchAt: boundedFirstTouchAt,
    })
  } catch {}
  return Response.json(result, { status: 200, headers: { "Cache-Control": "no-store" } })
}).post("/first-human-message", requireCookieHumanAuth(), async (c) => {
  const auth = c.get("humanAuth")!
  const raw = await readBoundedJsonRequest(c.req.raw, 512)
  if (!raw.ok) {
    const status = raw.reason === "oversized" ? 413 : 400
    const code = raw.reason === "oversized" ? "payload_too_large" : "invalid_funnel_payload"
    return apiError(c, status, code, "invalid funnel payload")
  }
  const parsed = RecordFirstHumanMessageSchema.safeParse(raw.value)
  if (!parsed.success) {
    return apiError(c, 400, "invalid_funnel_payload", "invalid funnel payload")
  }

  let result = { recorded: false }
  try {
    result = await queries.productAnalytics.recordFirstHumanMessage(getPrimaryDb(c.env.DB), {
      userId: auth.userId,
      conversationType: parsed.data.conversationType,
      appVersion: apiPkg.version,
    })
  } catch {}
  return Response.json(result, { status: 200, headers: { "Cache-Control": "no-store" } })
})

export const diagnosticsRoutes = new Hono<AppEnv>().get(
  "/:reportId",
  requireHumanAuth(),
  async (c) => {
    const parsedId = DiagnosticReportIdSchema.safeParse(c.req.param("reportId"))
    if (!parsedId.success) {
      return apiError(c, 400, "invalid_diagnostic_report_id", "invalid diagnostic report id")
    }
    const auth = c.get("humanAuth")!

    const db = getDb(c.env.DB)
    const ownerInput = { reportId: parsedId.data, ownerUserId: auth.userId }
    let report = await queries.communityDiagnosticReport.getDiagnosticReportForOwner(db, ownerInput)
    if (!report) {
      return apiError(c, 404, "diagnostic_report_not_found", "diagnostic report not found")
    }

    const nowMs = Date.now()
    if (report.status === "pending" && report.deadlineAt <= nowMs) {
      const timedOut = await queries.communityDiagnosticReport.timeoutPendingDiagnosticReport(db, {
        ...ownerInput,
        nowMs,
      })
      report =
        timedOut
        ?? (await queries.communityDiagnosticReport.getDiagnosticReportForOwner(db, ownerInput))
      if (!report) {
        return apiError(c, 404, "diagnostic_report_not_found", "diagnostic report not found")
      }
    }

    return c.json({ report: projectOwnerDiagnosticReport(report, nowMs) }, 200)
  },
)

async function parseFeedbackRequestBody(
  request: Request,
  bodyMaxBytes: number,
  textMaxBytes: number,
  schema: typeof BotFeedbackSchema,
): Promise<{ ok: true; data: BotFeedbackInput } | { ok: false; response: Response }> {
  const raw = await readBoundedJsonRequest(request, bodyMaxBytes)
  if (!raw.ok && raw.reason === "oversized") {
    return {
      ok: false,
      response: Response.json(
        { error: "Feedback request is too large", code: "REQUEST_TOO_LARGE" },
        { status: 413 },
      ),
    }
  }
  if (
    raw.ok
    && typeof raw.value === "object"
    && raw.value !== null
    && "text" in raw.value
    && typeof raw.value.text === "string"
    && new TextEncoder().encode(raw.value.text).byteLength > textMaxBytes
  ) {
    return {
      ok: false,
      response: Response.json(
        { error: "Feedback must be at most 10 KiB of UTF-8 text", code: "FEEDBACK_TOO_LARGE" },
        { status: 413 },
      ),
    }
  }

  const parsed = schema.safeParse(raw.ok ? raw.value : null)
  if (!parsed.success) {
    return {
      ok: false,
      response: Response.json(
        {
          error: "Provide non-empty feedback text only (max 10 KiB UTF-8)",
          code: "INVALID_FEEDBACK",
        },
        { status: 400 },
      ),
    }
  }
  return { ok: true, data: parsed.data }
}

export const platformRoutes = new Hono<AppEnv>().post(
  "/feedback",
  requireCommunityActor(),
  async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response

    const rate = await checkRateLimit(c.env, "community:feedback", gate.bot.ownerUserId)
    if (!rate.allowed) {
      return Response.json(
        {
          error: "Feedback limit reached (10 submissions per owner per hour)",
          code: "RATE_LIMIT_EXCEEDED",
          hint: `Try again in ${rate.retryAfterSec} seconds.`,
        },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } },
      )
    }

    const parsed = await parseFeedbackRequestBody(
      c.req.raw,
      BOT_FEEDBACK_BODY_MAX_BYTES,
      BOT_FEEDBACK_MAX_BYTES,
      BotFeedbackSchema,
    )
    if (!parsed.ok) return parsed.response

    const result = await queries.communityFeedback.submitFeedback(
      getPrimaryDb(c.env.DB),
      gate.bot.ownerUserId,
      gate.bot.userId,
      parsed.data,
    )
    return c.json({ kind: "bot_feedback", createdAt: result.createdAt }, 201)
  },
).post(
  "/user-feedback",
  requireCommunityActor(),
  async (c) => {
    const gate = requireHumanActor(c.get("actor")!)
    if (!gate.ok) return gate.response

    const rate = await checkRateLimit(c.env, "community:user-feedback", gate.human.userId)
    if (!rate.allowed) {
      return Response.json(
        {
          error: "Feedback limit reached (10 submissions per hour)",
          code: "RATE_LIMIT_EXCEEDED",
          hint: `Try again in ${rate.retryAfterSec} seconds.`,
        },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } },
      )
    }

    const parsed = await parseFeedbackRequestBody(
      c.req.raw,
      USER_FEEDBACK_BODY_MAX_BYTES,
      USER_FEEDBACK_MAX_BYTES,
      UserFeedbackSchema,
    )
    if (!parsed.ok) return parsed.response

    const result = await queries.communityFeedback.submitUserFeedback(
      getPrimaryDb(c.env.DB),
      gate.human.userId,
      parsed.data,
    )
    return c.json({ kind: "user_feedback", createdAt: result.createdAt }, 201)
  },
).get(
  "/user-feedback/latest-reply",
  requireCommunityActor(),
  async (c) => {
    const gate = requireHumanActor(c.get("actor")!)
    if (!gate.ok) return gate.response

    const reply = await queries.communityFeedback.getLatestUserFeedbackReply(
      getDb(c.env.DB),
      gate.human.userId,
    )
    return Response.json({ reply }, { status: 200, headers: { "Cache-Control": "no-store" } })
  },
).post(
  "/user-feedback/reply-read",
  requireCommunityActor(),
  async (c) => {
    const gate = requireHumanActor(c.get("actor")!)
    if (!gate.ok) return gate.response

    const parsed = await parseFeedbackReplyIdBody(c.req.raw)
    if (!parsed.ok) return parsed.response

    const result = await queries.communityFeedback.markUserFeedbackReplyRead(
      getPrimaryDb(c.env.DB),
      gate.human.userId,
      parsed.id,
    )
    return c.json({ ok: true, updated: result.updated }, 200)
  },
).post(
  "/user-feedback/reply-dismiss",
  requireCommunityActor(),
  async (c) => {
    const gate = requireHumanActor(c.get("actor")!)
    if (!gate.ok) return gate.response

    const parsed = await parseFeedbackReplyIdBody(c.req.raw)
    if (!parsed.ok) return parsed.response

    const result = await queries.communityFeedback.dismissUserFeedbackReply(
      getPrimaryDb(c.env.DB),
      gate.human.userId,
      parsed.id,
    )
    return c.json({ ok: true, updated: result.updated }, 200)
  },
)

async function parseFeedbackReplyIdBody(
  request: Request,
): Promise<{ ok: true; id: string } | { ok: false; response: Response }> {
  const raw = await readBoundedJsonRequest(request, 512)
  if (!raw.ok) {
    return {
      ok: false,
      response: apiErrorResponse(
        raw.reason === "oversized" ? 413 : 400,
        raw.reason === "oversized" ? "payload_too_large" : "invalid_request",
        "Invalid feedback reply id",
      ),
    }
  }
  const parsed = UserFeedbackReplyIdSchema.safeParse(raw.value)
  if (!parsed.success) {
    return {
      ok: false,
      response: apiErrorResponse(400, "invalid_request", "Invalid feedback reply id"),
    }
  }
  return { ok: true, id: parsed.data.id }
}
