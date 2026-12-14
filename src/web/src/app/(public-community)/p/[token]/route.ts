import { getCloudflareContext } from "@opennextjs/cloudflare"
import { AlookPagePublicTokenSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import type { NextRequest } from "next/server"
import { getDb } from "@/lib/db"
import {
  headDocMetadataFromR2,
  matchPublicDocEdgeCache,
  normalizeDocEtag,
  putPublicDocEdgeCache,
  readDocFromR2,
} from "@alook/shared/doc-storage"
import { issuePublicPageViewer, pageHostOrigin } from "@alook/shared/page-viewer"
import { renderPublicDocResponse } from "@/lib/community/server/public-doc-html.server"
import {
  renderPublicPageRateLimitedResponse,
  renderPublicPageResponse,
  renderPublicPageUnavailableResponse,
} from "@/lib/community/server/public-page-html.server"
import { checkRateLimit } from "@/lib/rate-limit"

function clientIp(req: NextRequest): string {
  const cf = req.headers.get("cf-connecting-ip")?.trim()
  if (cf) return cf
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
  return forwarded || "unknown"
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ token: string }> },
) {
  const { token } = await context.params
  const parsed = AlookPagePublicTokenSchema.safeParse(token)
  if (!parsed.success) return renderPublicPageUnavailableResponse(404)

  const { env } = await getCloudflareContext({ async: true })
  const rateKey = `public:${await queries.communityPage.publicShareTokenHash(parsed.data)}:${clientIp(req)}`
  const rate = await checkRateLimit(env, "community:pageOpen", rateKey)
  if (!rate.allowed) {
    return renderPublicPageRateLimitedResponse(rate.retryAfterSec)
  }

  const db = getDb(env.DB)
  const page = await queries.communityPage.getPageByPublicShareToken(db, parsed.data)
  if (!page || !page.publicShareToken) return renderPublicPageUnavailableResponse(404)

  if (page.type === "docs") {
    if (!env.COMMUNITY_MEDIA) return renderPublicPageUnavailableResponse(503)
    const head = await headDocMetadataFromR2(env, page.id)
    if (!head) return renderPublicPageUnavailableResponse(404)
    const ifNoneMatch = req.headers.get("if-none-match")
    if (ifNoneMatch && normalizeDocEtag(ifNoneMatch) === head.etag) {
      return new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": "private, no-cache",
          ETag: `"${head.etag}"`,
        },
      })
    }
    const cacheVariant = `${head.etag}:${page.title}`
    const cachedDoc = await matchPublicDocEdgeCache(parsed.data, cacheVariant)
    if (cachedDoc) return cachedDoc
    const stored = await readDocFromR2(env, page.id)
    if (!stored) return renderPublicPageUnavailableResponse(404)
    const response = renderPublicDocResponse({
      title: page.title,
      markdown: stored.markdown,
      updatedAt: stored.updatedAt ?? page.createdAt,
      etag: stored.etag,
    })
    await putPublicDocEdgeCache(parsed.data, response, `${stored.etag}:${page.title}`)
    return response
  }

  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (!origin || !env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32) {
    return renderPublicPageUnavailableResponse(503)
  }

  const result = await issuePublicPageViewer(db, parsed.data, origin, Date.now(), {
    serviceKey: env.ALOOK_PAGE_SERVICE_KEY,
    pageHost: env.ALOOK_PAGE_HOST,
    page,
  })
  if (!result) return renderPublicPageUnavailableResponse(404)
  if ("unavailable" in result) return renderPublicPageUnavailableResponse(503)

  return renderPublicPageResponse({
    token: parsed.data,
    title: result.title,
    directUrl: result.directUrl,
    contentOrigin: result.contentOrigin,
  })
}
