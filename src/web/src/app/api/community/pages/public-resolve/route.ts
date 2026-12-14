// Kept on alook-web until alook-page-host switches its ALOOK_WEB Service Binding to alook-api.
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { AlookPagePublicTokenSchema, readBoundedJsonRequest } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { NextResponse, type NextRequest } from "next/server"
import { z } from "zod"
import { getDb, getPrimaryDb } from "@/lib/db"
import { pageServiceAuthorized } from "@alook/shared/page-viewer"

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
  const readDb = getDb(env.DB)
  const primaryDb = getPrimaryDb(env.DB)
  let page = await queries.communityPage.getPageByPublicShareToken(readDb, body.data.token)
  // Avoid spurious read-after-write 404 right after enabling public sharing on primary.
  if ((!page || !page.publicShareToken) && primaryDb !== readDb) {
    page = await queries.communityPage.getPageByPublicShareToken(primaryDb, body.data.token)
  }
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
