import { getCloudflareContext } from "@opennextjs/cloudflare"
import { AlookPagePublicTokenSchema, queries, readBoundedJsonRequest } from "@alook/shared"
import { NextResponse, type NextRequest } from "next/server"
import { z } from "zod"
import { getDb } from "@/lib/db"
import { pageServiceAuthorized } from "@/lib/community/server/page-viewer.server"

const bodySchema = z.strictObject({ token: AlookPagePublicTokenSchema })
const headers = { "Cache-Control": "private, no-store" }

export async function POST(req: NextRequest) {
  const { env } = await getCloudflareContext({ async: true })
  if (!pageServiceAuthorized(req, env.ALOOK_PAGE_SERVICE_KEY)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers })
  }
  const raw = await readBoundedJsonRequest(req, 2048)
  const body = bodySchema.safeParse(raw.ok ? raw.value : null)
  if (!body.success) {
    return NextResponse.json({ error: "Invalid public share token" }, { status: 400, headers })
  }
  const page = await queries.communityPage.getPageByPublicShareToken(getDb(env.DB), body.data.token)
  if (!page || !page.publicShareToken) {
    return NextResponse.json({ error: "Page not found" }, { status: 404, headers })
  }
  const publicTokenHash = await queries.communityPage.publicShareTokenHash(page.publicShareToken)
  return NextResponse.json({
    artifactId: page.artifactId,
    title: page.title,
    type: page.type,
    publicTokenHash,
  }, { headers })
}
