import { AlookPagePublicTokenSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import {
  headDocMetadataFromR2,
  matchPublicDocEdgeCache,
  normalizeDocEtag,
  putPublicDocEdgeCache,
  readDocFromR2,
} from "@alook/shared/doc-storage"
import { issuePublicPageViewer, pageHostOrigin } from "@alook/shared/page-viewer"
import { Hono } from "hono"
import { getDb } from "../services/db"
import { renderPublicDocResponse } from "../services/public-doc-html"
import {
  renderPublicPageRateLimitedResponse,
  renderPublicPageResponse,
  renderPublicPageUnavailableResponse,
} from "../services/public-page-html"
import { checkRateLimit } from "../services/rate-limit"
import { resolveClientIp } from "../services/request-security"
import type { AppEnv } from "../types"

export const publicShareRoutes = new Hono<AppEnv>().get("/:token", async (c) => {
  const token = c.req.param("token")
  const parsed = AlookPagePublicTokenSchema.safeParse(token)
  if (!parsed.success) return renderPublicPageUnavailableResponse(404)

  const rateKey = `public:${await queries.communityPage.publicShareTokenHash(parsed.data)}:${resolveClientIp(c.req.raw)}`
  const rate = await checkRateLimit(c.env, "community:pageOpen", rateKey)
  if (!rate.allowed) {
    return renderPublicPageRateLimitedResponse(rate.retryAfterSec)
  }

  const db = getDb(c.env.DB)
  const page = await queries.communityPage.getPageByPublicShareToken(db, parsed.data)
  if (!page || !page.publicShareToken) return renderPublicPageUnavailableResponse(404)

  if (page.type === "docs") {
    if (!c.env.COMMUNITY_MEDIA) return renderPublicPageUnavailableResponse(503)
    const head = await headDocMetadataFromR2(c.env, page.id)
    if (!head) return renderPublicPageUnavailableResponse(404)
    const ifNoneMatch = c.req.header("if-none-match")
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
    const stored = await readDocFromR2(c.env, page.id)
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

  const origin = pageHostOrigin(c.env.ALOOK_PAGE_ORIGIN)
  if (
    !origin
    || !c.env.ALOOK_PAGE_SERVICE_KEY
    || Buffer.byteLength(c.env.ALOOK_PAGE_SERVICE_KEY) < 32
  ) {
    return renderPublicPageUnavailableResponse(503)
  }

  const result = await issuePublicPageViewer(db, parsed.data, origin, Date.now(), {
    serviceKey: c.env.ALOOK_PAGE_SERVICE_KEY,
    pageHost: c.env.ALOOK_PAGE_HOST,
    page,
    nodeEnv: c.env.NODE_ENV,
  })
  if (!result) return renderPublicPageUnavailableResponse(404)
  if ("unavailable" in result) return renderPublicPageUnavailableResponse(503)

  return renderPublicPageResponse({
    token: parsed.data,
    title: result.title,
    directUrl: result.directUrl,
    contentOrigin: result.contentOrigin,
  })
})
