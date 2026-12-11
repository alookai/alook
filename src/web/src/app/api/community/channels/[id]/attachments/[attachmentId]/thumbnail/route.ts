import { withAuth } from "@/lib/middleware/auth-policy"
import { NextResponse, type NextRequest } from "next/server"
import { createLogger } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { withPrivateMediaCache } from "@/lib/middleware/private-media-cache"
import { authorizeAttachment } from "@/lib/community/server/attachment-authorization.server"
import { ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "@/lib/community/storage"
import { withR2Retry } from "@/lib/community/media/r2-retry"

const log = createLogger({ service: "community-attachment-thumbnail-download" })

export const GET = withPrivateMediaCache(withAuth(communityActorPolicy(), async (_req: NextRequest, ctx) => {
  const attachmentId = ctx.params?.attachmentId
  if (!attachmentId) {
    return NextResponse.json({ error: "attachment not found" }, { status: 404 })
  }

  try {
    const authz = await authorizeAttachment(ctx.actor, getPrimaryDb(ctx.env.DB), attachmentId)
    if (!authz.ok || authz.row.thumbnailR2Key === null) {
      return NextResponse.json({ error: "attachment not found" }, { status: 404 })
    }

    const thumbnailR2Key = authz.row.thumbnailR2Key
    const fetched = await withR2Retry(async () => {
      const obj = await ctx.env.COMMUNITY_MEDIA.get(thumbnailR2Key)
      if (!obj) return null
      const buffer = await obj.arrayBuffer()
      return buffer
    }, { op: "get", retryNetworkLoss: true })
    if (!fetched) {
      return NextResponse.json({ error: "attachment storage unavailable" }, { status: 502 })
    }

    return new Response(fetched, {
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Disposition": "inline",
        "Cache-Control": ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
        "X-Content-Type-Options": "nosniff",
      },
    })
  } catch (err) {
    log.error("attachment_thumbnail_route_failure", {
      route: "channels/[id]/attachments/[attachmentId]/thumbnail",
      actorKind: ctx.actor.kind,
      userId: ctx.actor.userId,
      cause: err instanceof Error ? err.stack ?? err.message : String(err),
    })
    return NextResponse.json({ error: "internal error", code: "internal" }, { status: 500 })
  }
}))
