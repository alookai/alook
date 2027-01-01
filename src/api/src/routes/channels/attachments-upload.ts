import { createLogger } from "@alook/shared"
import { type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor } from "../../middleware/auth"
import { apiError } from "../../middleware/api-error"
import { handleRouteInternalError } from "../../middleware/error-handler"
import { apiErrorResponse } from "../../services/api-error"
import {
  runHumanAttachmentUpload,
  uploadAndPersistAttachment,
} from "../../services/attachment-upload"
import { getPrimaryDb } from "../../services/db"
import { checkRateLimit } from "../../services/rate-limit"
import { resolveMessageTarget } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"

const log = createLogger({ service: "api-community-attachments-upload" })

const UPLOAD_RATE_LIMIT_ERROR = "Upload limit reached. Try again shortly."

async function authorizeBotUploadTarget(
  db: Database,
  botUserId: string,
  target: string,
): Promise<Response | null> {
  const resolved = await resolveMessageTarget(db, botUserId, { ref: target }, "bot", "communicate")
  if (!resolved.ok) {
    return Response.json(
      { error: resolved.error, ...(resolved.hint ? { hint: resolved.hint } : {}) },
      { status: resolved.status },
    )
  }
  return null
}

export const channelAttachmentsUploadRoutes = new Hono<AppEnv>().post(
  "/:id/attachments",
  requireCommunityActor(),
  async (c) => {
    const actor = c.get("actor")!
    const ownerId = actor.kind === "human" ? actor.userId : actor.ownerUserId
    const rateLimitPromise = checkRateLimit(c.env, "community:upload", ownerId)
    void rateLimitPromise.catch(() => undefined)

    if (actor.kind === "bot") {
      const botUserId = actor.userId
      try {
        const db = getPrimaryDb(c.env.DB)
        const url = new URL(c.req.url)
        const target = url.searchParams.get("target")
        if (target !== null && target.length > 0) {
          const [rateSettled, targetSettled] = await Promise.allSettled([
            rateLimitPromise,
            authorizeBotUploadTarget(db, botUserId, target),
          ])
          if (rateSettled.status === "rejected") throw rateSettled.reason
          if (!rateSettled.value.allowed) {
            return apiErrorResponse(
              429,
              "rate_limited",
              UPLOAD_RATE_LIMIT_ERROR,
              undefined,
              { "Retry-After": String(rateSettled.value.retryAfterSec) },
            )
          }
          if (targetSettled.status === "rejected") throw targetSettled.reason
          if (targetSettled.value) return targetSettled.value
        } else {
          const rate = await rateLimitPromise
          if (!rate.allowed) {
            return apiErrorResponse(
              429,
              "rate_limited",
              UPLOAD_RATE_LIMIT_ERROR,
              undefined,
              { "Retry-After": String(rate.retryAfterSec) },
            )
          }
          if (target !== null) return apiError(c, 400, "invalid_request", "missing target query param")
        }
        return await uploadAndPersistAttachment(
          c.req.raw,
          db,
          c.env.COMMUNITY_MEDIA,
          botUserId,
          "application/octet-stream",
          { uploadScope: "bot" },
        )
      } catch (err) {
        return handleRouteInternalError(c, log, "attachment_route_failure", {
          route: "channels/[id]/attachments",
          botUserId,
        }, err)
      }
    }

    return runHumanAttachmentUpload(c.req.raw, {
      db: getPrimaryDb(c.env.DB),
      bucket: c.env.COMMUNITY_MEDIA,
      userId: actor.userId,
      channelId: c.req.param("id"),
      rateLimitPromise,
    })
  },
)
