import { createLogger } from "@alook/shared/logger"
import { Hono } from "hono"
import { requireCommunityActor } from "../middleware/auth"
import { privateMediaResponseCacheMiddleware } from "../middleware/private-media-cache"
import { authorizeAttachment } from "../services/attachment-media"
import { getPrimaryDb } from "../services/db"
import {
  htmlPreviewIframeRequiredResponse,
  isBlockedHtmlPreviewFetchMetadata,
} from "../services/html-attachment-preview"
import {
  mintHtmlPreviewTarget,
  validatePreviewableHtmlAttachment,
} from "../services/html-preview-token"
import type { AppEnv } from "../types"

const log = createLogger({ service: "community-html-preview" })
const SHIM_REDIRECT_VARY = "Cookie, Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site"

function decodeRawPreviewParams(
  requestUrl: string,
): { ok: true; channelId: string; attachmentId: string } | { ok: false } {
  const pathname = new URL(requestUrl).pathname
  const match = /^\/c\/preview\/channels\/([^/]+)\/attachments\/([^/]+)$/.exec(pathname)
  if (!match) return { ok: false }
  try {
    const channelId = decodeURIComponent(match[1]!)
    const attachmentId = decodeURIComponent(match[2]!)
    return channelId && attachmentId ? { ok: true, channelId, attachmentId } : { ok: false }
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
    if (actor.kind !== "human" || actor.isBot) {
      return c.json({ error: "forbidden" }, 403)
    }
    const decoded = decodeRawPreviewParams(c.req.url)
    if (!decoded.ok || c.req.query("preview") !== "html") {
      return c.json({ error: "attachment not found" }, 404)
    }

    const { channelId, attachmentId } = decoded
    const userId = actor.userId
    try {
      const db = getPrimaryDb(c.env.DB)
      const authz = await authorizeAttachment(actor, db, attachmentId, {
        requireHuman: true,
        channelId,
      })
      if (!authz.ok) {
        return c.json({ error: "attachment not found" }, 404)
      }
      const invalid = validatePreviewableHtmlAttachment(authz.row)
      if (invalid) return invalid
      const minted = mintHtmlPreviewTarget(c.env, c.req.url, {
        attachmentId,
        channelId,
        userId,
        appVersion: c.req.query("v"),
        headers: c.req.raw.headers,
      })
      if (!minted) {
        return c.json({ error: "HTML preview unavailable" }, 503)
      }
      return new Response(null, {
        status: 302,
        headers: {
          Location: minted.previewUrl,
          "Cache-Control": "private, no-store",
          "Referrer-Policy": "no-referrer",
          Vary: SHIM_REDIRECT_VARY,
          "X-Content-Type-Options": "nosniff",
        },
      })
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
