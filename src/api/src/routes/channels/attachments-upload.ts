import { createLogger, decodePiiAttachmentFiltersHeader, PII_ATTACHMENT_FILTERS_HEADER, serializePiiAttachmentFilters } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor } from "../../middleware/auth"
import {
  handleAttachmentUpload,
  runHumanAttachmentUpload,
} from "../../services/attachment-upload"
import { getPrimaryDb } from "../../services/db"
import {
  canCommunicateInServerChannel,
  requireChannelMember,
  requireDMCommunicationAccess,
} from "../../services/permissions"
import { checkRateLimit } from "../../services/rate-limit"
import { resolveTargetForMember } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"
import { requireBotActor } from "../route-helpers"

const log = createLogger({ service: "api-community-attachments-upload" })

function rateLimitExceededResponse(retryAfterSec: number): Response {
  return Response.json(
    { error: "Upload limit reached. Try again shortly." },
    { status: 429, headers: { "Retry-After": String(retryAfterSec) } },
  )
}

async function authorizeBotUploadTarget(
  db: Database,
  botUserId: string,
  target: string,
): Promise<Response | null> {
  const resolved = await resolveTargetForMember(db, botUserId, target)
  if ("error" in resolved) {
    return Response.json(
      { error: resolved.message, ...(resolved.hint ? { hint: resolved.hint } : {}) },
      { status: resolved.error },
    )
  }
  if (resolved.kind === "dm") {
    const gate = await requireDMCommunicationAccess(db, resolved.channelId, botUserId)
    if (!gate.ok) return Response.json({ error: gate.error }, { status: gate.status })
    return null
  }
  const gate = await requireChannelMember(db, resolved.channelId, botUserId)
  if (!gate.ok) return Response.json({ error: gate.error }, { status: gate.status })
  if (gate.value.serverId) {
    const canWrite = await canCommunicateInServerChannel(db, gate.value, botUserId)
    if (!canWrite) return Response.json({ error: "This channel is read-only" }, { status: 403 })
  }
  return null
}

export const channelAttachmentsUploadRoutes = new Hono<AppEnv>().post(
  "/:id/attachments",
  requireCommunityActor({ allowWorkThreadMachine: true }),
  async (c) => {
    const actor = c.get("actor")!
    const ownerId = actor.kind === "human" ? actor.userId : actor.ownerUserId
    const rateLimitPromise = checkRateLimit(c.env, "community:upload", ownerId)
    void rateLimitPromise.catch(() => undefined)

    if (actor.kind === "work_thread_machine") {
      const pathChannelId = c.req.param("id")
      const hasCrossChannelPath = Boolean(
        pathChannelId && pathChannelId !== "resolve" && pathChannelId !== actor.workThreadId,
      )
      const hasCrossTargetQuery = [...new URL(c.req.url).searchParams.keys()].some((k) =>
        /^(?:target|ref|channel|channelid|channel_id)$/i.test(k),
      )
      if (hasCrossChannelPath || hasCrossTargetQuery) {
        await rateLimitPromise.catch(() => undefined)
        return c.json(
          { error: "forbidden: work thread uploads are restricted to the bound work thread" },
          403,
        )
      }
      try {
        const rate = await rateLimitPromise
        if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec)

        const rawPiiFiltersHeader = c.req.header(PII_ATTACHMENT_FILTERS_HEADER) ?? null
        let piiFiltersJson: string | undefined
        if (rawPiiFiltersHeader !== null) {
          const decoded = decodePiiAttachmentFiltersHeader(rawPiiFiltersHeader)
          if (!decoded.ok) {
            return c.json({ error: "invalid pii filters" }, 400)
          }
          piiFiltersJson = serializePiiAttachmentFilters(decoded.filters)
        }

        const db = getPrimaryDb(c.env.DB)
        const result = await handleAttachmentUpload(c.req.raw, c.env.COMMUNITY_MEDIA)
        if (!result.ok) return c.json({ error: result.error }, result.status)

        const row = await queries.communityAttachment.createAttachment(db, {
          uploaderId: actor.ownerUserId,
          r2Key: result.r2Key,
          thumbnailR2Key: result.thumbnailR2Key,
          filename: result.filename,
          contentType: result.contentType,
          size: result.size,
          width: result.width,
          height: result.height,
          ...(result.displayMode ? { displayMode: result.displayMode } : {}),
          ...(piiFiltersJson ? { piiFilters: piiFiltersJson } : {}),
        })

        return c.json({
          id: row.id,
          filename: row.filename,
          contentType: result.contentType || "application/octet-stream",
          size: result.size,
          hasThumbnail: result.thumbnailR2Key !== null,
          ...(result.width !== undefined ? { width: result.width } : {}),
          ...(result.height !== undefined ? { height: result.height } : {}),
          ...(result.displayMode ? { displayMode: result.displayMode } : {}),
        })
      } catch (err) {
        log.error("attachment_route_failure", {
          route: "channels/[id]/attachments",
          workThreadId: actor.workThreadId,
          cause: err instanceof Error ? err.stack ?? err.message : String(err),
        })
        return c.json({ error: "internal error", code: "internal" }, 500)
      }
    }

    if (actor.kind === "bot") {
      const gate0 = requireBotActor(actor)
      if (!gate0.ok) {
        await rateLimitPromise.catch(() => undefined)
        return gate0.response
      }
      const botUserId = gate0.bot.userId
      try {
        const db = getPrimaryDb(c.env.DB)
        const target = new URL(c.req.url).searchParams.get("target")
        if (target !== null && target.length > 0) {
          const [rateSettled, targetSettled] = await Promise.allSettled([
            rateLimitPromise,
            authorizeBotUploadTarget(db, botUserId, target),
          ])
          if (rateSettled.status === "rejected") throw rateSettled.reason
          if (!rateSettled.value.allowed) {
            return rateLimitExceededResponse(rateSettled.value.retryAfterSec)
          }
          if (targetSettled.status === "rejected") throw targetSettled.reason
          if (targetSettled.value) return targetSettled.value
        } else {
          const rate = await rateLimitPromise
          if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec)
          if (target !== null) return c.json({ error: "missing target query param" }, 400)
        }

        const rawPiiFiltersHeader = c.req.header(PII_ATTACHMENT_FILTERS_HEADER) ?? null
        let piiFiltersJson: string | undefined
        if (rawPiiFiltersHeader !== null) {
          const decoded = decodePiiAttachmentFiltersHeader(rawPiiFiltersHeader)
          if (!decoded.ok) {
            return c.json({ error: "invalid pii filters" }, 400)
          }
          piiFiltersJson = serializePiiAttachmentFilters(decoded.filters)
        }

        const result = await handleAttachmentUpload(c.req.raw, c.env.COMMUNITY_MEDIA)
        if (!result.ok) return c.json({ error: result.error }, result.status)

        const row = await queries.communityAttachment.createAttachment(db, {
          uploaderId: botUserId,
          r2Key: result.r2Key,
          thumbnailR2Key: result.thumbnailR2Key,
          filename: result.filename,
          contentType: result.contentType,
          size: result.size,
          width: result.width,
          height: result.height,
          ...(result.displayMode ? { displayMode: result.displayMode } : {}),
          ...(piiFiltersJson ? { piiFilters: piiFiltersJson } : {}),
        })

        return c.json({
          id: row.id,
          filename: row.filename,
          contentType: result.contentType || "application/octet-stream",
          size: result.size,
          hasThumbnail: result.thumbnailR2Key !== null,
          ...(result.width !== undefined ? { width: result.width } : {}),
          ...(result.height !== undefined ? { height: result.height } : {}),
          ...(result.displayMode ? { displayMode: result.displayMode } : {}),
        })
      } catch (err) {
        log.error("attachment_route_failure", {
          route: "channels/[id]/attachments",
          botUserId,
          cause: err instanceof Error ? err.stack ?? err.message : String(err),
        })
        return c.json({ error: "internal error", code: "internal" }, 500)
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
