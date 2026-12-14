import { randomBytes } from "node:crypto"
import { AlookPageSharePatchSchema, readBoundedJsonRequest } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { NextResponse } from "next/server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { getPrimaryDb } from "@/lib/db"
import { purgePublicDocEdgeCache } from "@alook/shared/doc-storage"
import { buildPublicShareUrl, invalidatePageHostAccess, syncPageHostPublicShare } from "@alook/shared/page-viewer"

const headers = { "Cache-Control": "private, no-store" }

function sharePayload(configuredOrigin: string | undefined, reqUrl: string, token: string | null) {
  return {
    canManage: true as const,
    publicAccess: token !== null,
    shareUrl: token ? buildPublicShareUrl(configuredOrigin, reqUrl, token) : null,
  }
}

export const GET = withAuth(humanAuthPolicy, async (req, ctx) => {
  const page = await queries.communityPage.getOwnedPage(getPrimaryDb(ctx.env.DB), ctx.params!.id!, ctx.userId)
  if (!page) return NextResponse.json({ error: "Page not found" }, { status: 404, headers })
  return NextResponse.json(sharePayload(ctx.env.ALOOK_PUBLIC_SHARE_ORIGIN, req.url, page.publicShareToken), { headers })
})

export const PATCH = withAuth(humanAuthPolicy, async (req, ctx) => {
  const raw = await readBoundedJsonRequest(req, 1024)
  const parsed = AlookPageSharePatchSchema.safeParse(raw.ok ? raw.value : null)
  if (!parsed.success) return NextResponse.json({ error: "Invalid Page share setting" }, { status: 400, headers })
  const db = getPrimaryDb(ctx.env.DB)
  const existing = await queries.communityPage.getOwnedPage(db, ctx.params!.id!, ctx.userId)
  if (!existing) return NextResponse.json({ error: "Page not found" }, { status: 404, headers })
  const nextToken = parsed.data.publicAccess ? randomBytes(32).toString("base64url") : null
  const updated = await queries.communityPage.setPagePublicShareToken(db, ctx.params!.id!, ctx.userId, nextToken)
  if (!updated) return NextResponse.json({ error: "Page not found" }, { status: 404, headers })
  if (existing.type === "docs") {
    if (!parsed.data.publicAccess && existing.publicShareToken) {
      await purgePublicDocEdgeCache(existing.publicShareToken)
    }
  } else if (parsed.data.publicAccess && updated.publicShareToken) {
    const tokenHash = await queries.communityPage.publicShareTokenHash(updated.publicShareToken)
    await syncPageHostPublicShare(ctx.env, updated.artifactId, tokenHash)
  } else if (!parsed.data.publicAccess) {
    await invalidatePageHostAccess(ctx.env, updated.artifactId)
  }
  return NextResponse.json(sharePayload(ctx.env.ALOOK_PUBLIC_SHARE_ORIGIN, req.url, updated.publicShareToken), { headers })
})
