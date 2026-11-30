import { randomBytes } from "node:crypto"
import { AlookPageSharePatchSchema, queries, readBoundedJsonRequest } from "@alook/shared"
import { NextResponse } from "next/server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { getPrimaryDb } from "@/lib/db"
import { invalidatePageHostAccess } from "@/lib/community/page-viewer.server"

const headers = { "Cache-Control": "private, no-store" }

function sharePayload(reqUrl: string, token: string | null) {
  return {
    canManage: true as const,
    publicAccess: token !== null,
    shareUrl: token ? new URL(`/p/${token}`, reqUrl).href : null,
  }
}

export const GET = withAuth(humanAuthPolicy, async (req, ctx) => {
  const page = await queries.communityPage.getOwnedPage(getPrimaryDb(ctx.env.DB), ctx.params!.id!, ctx.userId)
  if (!page) return NextResponse.json({ error: "Page not found" }, { status: 404, headers })
  return NextResponse.json(sharePayload(req.url, page.publicShareToken), { headers })
})

export const PATCH = withAuth(humanAuthPolicy, async (req, ctx) => {
  const raw = await readBoundedJsonRequest(req, 1024)
  const parsed = AlookPageSharePatchSchema.safeParse(raw.ok ? raw.value : null)
  if (!parsed.success) return NextResponse.json({ error: "Invalid Page share setting" }, { status: 400, headers })
  const db = getPrimaryDb(ctx.env.DB)
  const nextToken = parsed.data.publicAccess ? randomBytes(32).toString("base64url") : null
  const updated = await queries.communityPage.setPagePublicShareToken(db, ctx.params!.id!, ctx.userId, nextToken)
  if (!updated) return NextResponse.json({ error: "Page not found" }, { status: 404, headers })
  if (!parsed.data.publicAccess) {
    await invalidatePageHostAccess(ctx.env, updated.artifactId)
  }
  return NextResponse.json(sharePayload(req.url, updated.publicShareToken), { headers })
})
