import { createLogger } from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor } from "../../middleware/auth"
import {
  runHumanAttachmentUpload,
  uploadAndPersistAttachment,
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
        return await uploadAndPersistAttachment(
          c.req.raw,
          getPrimaryDb(c.env.DB),
          c.env.COMMUNITY_MEDIA,
          actor.ownerUserId,
          "application/octet-stream",
        )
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
      const botUserId = actor.userId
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
        return await uploadAndPersistAttachment(
          c.req.raw,
          db,
          c.env.COMMUNITY_MEDIA,
          botUserId,
          "application/octet-stream",
        )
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
