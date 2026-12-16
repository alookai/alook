import { createLogger } from "@alook/shared/logger"
import { Hono } from "hono"
import { requireCommunityActor } from "../middleware/auth"
import { privateMediaResponseCacheMiddleware } from "../middleware/private-media-cache"
import { authorizeAttachment } from "../services/attachment-media"
import { getPrimaryDb } from "../services/db"
import {
  htmlPreviewIframeRequiredResponse,
  isBlockedHtmlPreviewFetchMetadata,
  serveSandboxedHtmlPreview,
} from "../services/html-attachment-preview"
import type { AppEnv } from "../types"

const log = createLogger({ service: "community-html-preview" })

function decodeRawAttachmentId(requestUrl: string): { ok: true; value: string } | { ok: false } {
  const pathname = new URL(requestUrl).pathname
  const match = /^\/c\/preview\/channels\/([^/]+)\/attachments\/([^/]+)$/.exec(pathname)
  if (!match) return { ok: false }
  try {
    decodeURIComponent(match[1]!)
    const attachmentId = decodeURIComponent(match[2]!)
    return attachmentId ? { ok: true, value: attachmentId } : { ok: false }
  } catch {
    return { ok: false }
  }
}

export const attachmentPreviewRoutes = new Hono<AppEnv>()
  .use("/channels/:id/attachments/:attachmentId", privateMediaResponseCacheMiddleware)
  .get("/channels/:id/attachments/:attachmentId", requireCommunityActor(), async (c) => {
    if (isBlockedHtmlPreviewFetchMetadata(c.req.raw.headers)) {
      return htmlPreviewIframeRequiredResponse()
    }
    const actor = c.get("actor")!
    const decoded = decodeRawAttachmentId(c.req.url)
    if (
      !decoded.ok
      || actor.kind !== "human"
      || c.req.query("preview") !== "html"
    ) {
      return c.json({ error: "attachment not found" }, 404)
    }

    const attachmentId = decoded.value
    const userId = actor.userId
    try {
      const db = getPrimaryDb(c.env.DB)
      const authz = await authorizeAttachment(actor, db, attachmentId)
      if (!authz.ok) {
        return c.json({ error: "attachment not found" }, 404)
      }
      return await serveSandboxedHtmlPreview(c.req.raw, c.env, authz.row)
    } catch (err) {
      log.error("html_preview_route_failure", {
        route: "c/preview/channels/[id]/attachments/[attachmentId]",
        actorKind: actor.kind,
        userId,
        cause: err instanceof Error ? err.stack ?? err.message : String(err),
      })
      return c.json({ error: "internal error", code: "internal" }, 500)
    }
  })
