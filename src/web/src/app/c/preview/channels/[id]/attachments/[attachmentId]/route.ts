import { NextResponse, type NextRequest } from "next/server"
import { createLogger } from "@alook/shared"
import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { withPrivateMediaCache } from "@/lib/middleware/private-media-cache"
import { getPrimaryDb } from "@/lib/db"
import { authorizeAttachment } from "@/lib/community/server/attachment-authorization.server"
import { serveSandboxedHtmlPreview } from "@/lib/community/server/html-attachment-preview-response.server"

const log = createLogger({ service: "community-html-preview" })

/**
 * GET /c/preview/channels/[id]/attachments/[attachmentId]?preview=html
 *
 * Dedicated `/c/*` door for sandboxed inline HTML attachment previews so
 * native desktop/iOS/Android WebViews (which restrict navigation to `/c/*`)
 * can load HTML preview iframes without opening `/api/*` in the native
 * navigation allowlist.
 *
 * Security boundary: strictly serves human sandboxed HTML previews only
 * (`HTML_PREVIEW_CSP` with opaque-origin `sandbox` and `frame-ancestors 'self'`).
 * Raw attachment downloads and bot actors are always rejected with 404.
 */
export const GET = withPrivateMediaCache(withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const attachmentId = ctx.params?.attachmentId
  if (
    !attachmentId
    || ctx.actor.kind !== "human"
    || req.nextUrl.searchParams.get("preview") !== "html"
  ) {
    return NextResponse.json({ error: "attachment not found" }, { status: 404 })
  }

  const userId = ctx.actor.userId
  try {
    const db = getPrimaryDb(ctx.env.DB)
    const authz = await authorizeAttachment(ctx.actor, db, attachmentId)
    if (!authz.ok) {
      return NextResponse.json({ error: "attachment not found" }, { status: 404 })
    }
    return await serveSandboxedHtmlPreview(req, ctx.env, authz.row)
  } catch (err) {
    log.error("html_preview_route_failure", {
      route: "c/preview/channels/[id]/attachments/[attachmentId]",
      actorKind: ctx.actor.kind,
      userId,
      cause: err instanceof Error ? err.stack ?? err.message : String(err),
    })
    return NextResponse.json({ error: "internal error", code: "internal" }, { status: 500 })
  }
}))
