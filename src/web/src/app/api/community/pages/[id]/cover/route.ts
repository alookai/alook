import { createHash } from "node:crypto"
import { AlookPageSourceSchema, pageCoverContentType } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { NextResponse } from "next/server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { communityActorPolicy, requireBot } from "@/lib/middleware/community-actor"
import { getDb, getPrimaryDb } from "@/lib/db"
import { pageCoverKey, readPageCoverBody } from "@alook/shared/page-cover"

const cacheHeaders = { "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff" }
const failure = (status: number, error: string) => NextResponse.json({ error }, { status, headers: cacheHeaders })

export const GET = withAuth(humanAuthPolicy, async (request, ctx) => {
  const source = AlookPageSourceSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams))
  if (!source.success) return failure(400, "Invalid Page source")
  const findPage = async (targetDb: ReturnType<typeof getDb>) =>
    await queries.communityPage.getReadablePage(targetDb, ctx.params!.id!, ctx.userId, source.data.sourceMessageId)
    ?? (!source.data.sourceMessageId ? await queries.communityPage.getOwnedPage(targetDb, ctx.params!.id!, ctx.userId) : null)
  // Read from replica-capable session first; fall back to primary only on miss
  // so freshly published Page covers never 404 on a lagging replica.
  const page = await findPage(getDb(ctx.env.DB)) ?? await findPage(getPrimaryDb(ctx.env.DB))
  if (!page) return failure(404, "Page cover not found")
  if (!ctx.env.COMMUNITY_MEDIA) return failure(503, "Page cover storage unavailable")
  const image = await ctx.env.COMMUNITY_MEDIA.get(pageCoverKey(page.id))
  if (!image) return failure(404, "Page cover not found")
  const etag = image.customMetadata?.sha256 ? `"${image.customMetadata.sha256}"` : image.httpEtag
  const headers = { ...cacheHeaders, "Content-Type": image.httpMetadata?.contentType ?? "application/octet-stream", ETag: etag }
  const matched = request.headers.get("if-none-match")?.split(",").some(value => value.trim().replace(/^W\//, "") === etag || value.trim() === "*")
  if (matched) { await image.body.cancel(); return new Response(null, { status: 304, headers }) }
  return new Response(image.body, { headers })
})

export const PUT = withAuth(communityActorPolicy(), async (request, ctx) => {
  const actor = requireBot(ctx.actor)
  if (!actor.ok) return actor.response
  const db = getPrimaryDb(ctx.env.DB)
  const ownerUserId = actor.bot.ownerUserId
  const page = await queries.communityPage.getOwnedPage(db, ctx.params!.id!, ownerUserId)
  if (!page) return failure(404, "Page not found")
  if (!ctx.env.COMMUNITY_MEDIA) return failure(503, "Page cover storage unavailable")
  const body = await readPageCoverBody(request)
  if (!body.ok) return failure(body.status, "Page cover must be at most 2 MiB")
  const contentType = pageCoverContentType(body.bytes)
  if (!contentType || request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== contentType) return failure(415, "A PNG, JPEG or WebP Page cover is required")
  const sha256 = createHash("sha256").update(body.bytes).digest("hex")
  await ctx.env.COMMUNITY_MEDIA.put(pageCoverKey(page.id), body.bytes, { httpMetadata: { contentType }, customMetadata: { ownerId: ownerUserId, sha256 } })
  if (!await queries.communityPage.getOwnedPage(db, page.id, ownerUserId)) {
    await ctx.env.COMMUNITY_MEDIA.delete(pageCoverKey(page.id))
    return failure(404, "Page not found")
  }
  return NextResponse.json({ id: page.id, etag: `"${sha256}"` }, { headers: cacheHeaders })
})
