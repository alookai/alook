import { NextResponse } from "next/server"
import { queries } from "@alook/shared"
import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { getPrimaryDb } from "@/lib/db"
import { pageCoverKey } from "@/lib/community/server/page-cover.server"
import { deleteDocFromR2, purgePublicDocEdgeCache } from "@/lib/community/server/doc-storage.server"
import { fetchPageHost, pageHostOrigin } from "@/lib/community/server/page-viewer.server"

export const DELETE = withAuth(communityActorPolicy(), async (_req, ctx) => {
  const ownerUserId = ctx.actor.kind === "bot" ? ctx.actor.ownerUserId : ctx.actor.userId
  const db = getPrimaryDb(ctx.env.DB)
  const page = await queries.communityPage.getOwnedPage(db, ctx.params!.id!, ownerUserId)
  if (!page) {
    const cover = await ctx.env.COMMUNITY_MEDIA?.head(pageCoverKey(ctx.params!.id!))
    const coverOwner = cover?.customMetadata?.ownerId
    const ownsCover = coverOwner === ownerUserId || (ctx.actor.kind === "bot" && coverOwner === ctx.actor.userId)
    if (!ownsCover) return NextResponse.json({ error: "Page not found" }, { status: 404 })
    await ctx.env.COMMUNITY_MEDIA!.delete(pageCoverKey(ctx.params!.id!))
    return NextResponse.json({ deleted: true }, { headers: { "Cache-Control": "private, no-store" } })
  }
  if (!ctx.env.COMMUNITY_MEDIA) return NextResponse.json({ error: "Page cover storage unavailable" }, { status: 503 })
  if (page.type === "docs") {
    try {
      await deleteDocFromR2(ctx.env, page.id)
      await purgePublicDocEdgeCache(page.publicShareToken)
      await queries.communityPage.deleteOwnedPage(db, page.id, ownerUserId)
      return NextResponse.json({ deleted: true }, { headers: { "Cache-Control": "private, no-store" } })
    } catch {
      return NextResponse.json({ error: "Doc deletion failed; retry" }, { status: 503 })
    }
  }
  const origin = pageHostOrigin(ctx.env.ALOOK_PAGE_ORIGIN)
  if (!origin || !ctx.env.ALOOK_PAGE_HOST || !ctx.env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(ctx.env.ALOOK_PAGE_SERVICE_KEY) < 32) return NextResponse.json({ error: "Page host unavailable" }, { status: 503 })
  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${ctx.env.ALOOK_PAGE_SERVICE_KEY}`,
      "x-alook-subject": page.ownerUserId,
      ...(page.botId && page.botId !== page.ownerUserId ? { "x-alook-legacy-subject": page.botId } : {}),
    }
    const response = await fetchPageHost(ctx.env.ALOOK_PAGE_HOST, origin, `/alook/resources/${page.artifactId}`, {
      method: "DELETE", headers, signal: AbortSignal.timeout(30_000),
    })
    await response.body?.cancel()
    if (!response.ok) return NextResponse.json({ error: "Page deletion failed; retry" }, { status: 503 })
    await ctx.env.COMMUNITY_MEDIA.delete(pageCoverKey(page.id))
    await queries.communityPage.deleteOwnedPage(db, page.id, ownerUserId)
    await ctx.env.COMMUNITY_MEDIA.delete(pageCoverKey(page.id))
    return NextResponse.json({ deleted: true }, { headers: { "Cache-Control": "private, no-store" } })
  } catch { return NextResponse.json({ error: "Page deletion failed; retry" }, { status: 503 }) }
})
