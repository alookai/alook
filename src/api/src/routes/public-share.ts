import { AlookPagePublicTokenSchema } from "@alook/shared"
import { isDashboardStateFresh, mergeDashboardLiveState, parseDashboardContent } from "@alook/shared/dashboard"
import { queries } from "@alook/shared/db"
import {
  buildSlideCompositeEtag,
  headDocMetadataFromR2,
  headPageThemeCssFromR2,
  isDocBackedPageType,
  matchesIfNoneMatch,
  matchPublicDocEdgeCache,
  matchPublicSlideAssetEdgeCache,
  normalizeDocEtag,
  putPublicDocEdgeCache,
  putPublicSlideAssetEdgeCache,
  readDocFromR2,
  readPageThemeCssFromR2,
} from "@alook/shared/doc-storage"
import { issuePublicPageViewer, pageHostOrigin } from "@alook/shared/page-viewer"
import { isSafeSlideAssetName } from "@alook/shared/slide-markdown"
import { Hono } from "hono"
import { getDb } from "../services/db"
import { isLoopbackHostname, stripTrailingDots } from "../services/html-preview-token"
import { renderPublicDashboardResponse } from "../services/public-dashboard-html"
import { renderPublicDocResponse } from "../services/public-doc-html"
import { renderPublicSlidesResponse } from "../services/public-slides-html"
import {
  renderPublicPageRateLimitedResponse,
  renderPublicPageResponse,
  renderPublicPageUnavailableResponse,
} from "../services/public-page-html"
import { checkRateLimit } from "../services/rate-limit"
import { isProductionMode, resolveRateLimitIpKey } from "../services/request-security"
import type { AppEnv } from "../types"
import { servePageAssetResponse } from "./pages"
import { parseStoredPageState } from "./pages-interactive"
import { tryGetExecutionCtx } from "./route-helpers"

const PUBLIC_SHARE_PLAIN_NOT_FOUND_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
} as const

function resolveExternalPublicShareOrigin(
  configuredOrigin: string | undefined,
  requestUrl: string,
): string | null {
  const shareOrigin = pageHostOrigin(configuredOrigin)
  if (!shareOrigin) return null
  const reqUrl = new URL(requestUrl)
  const shareUrl = new URL(shareOrigin)
  if (isLoopbackHostname(reqUrl.hostname) && !isLoopbackHostname(shareUrl.hostname)) {
    return null
  }
  const reqHost = stripTrailingDots(reqUrl.hostname)
  const shareHost = stripTrailingDots(shareUrl.hostname)
  if (reqHost === shareHost && reqUrl.origin === shareOrigin) {
    return null
  }
  return shareOrigin
}

function publicShareRedirectResponse(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
    },
  })
}

async function publicPageOpenRateKey(request: Request, isProd: boolean): Promise<string> {
  return `public-ip:${await resolveRateLimitIpKey(request, isProd)}`
}

export const publicShareRoutes = new Hono<AppEnv>().get("/:token", async (c) => {
  const token = c.req.param("token")
  const parsed = AlookPagePublicTokenSchema.safeParse(token)
  const redirectOrigin = resolveExternalPublicShareOrigin(
    c.env.ALOOK_PUBLIC_SHARE_ORIGIN,
    c.req.url,
  )
  if (redirectOrigin) {
    if (!parsed.success) {
      return new Response("Not found\n", {
        status: 404,
        headers: PUBLIC_SHARE_PLAIN_NOT_FOUND_HEADERS,
      })
    }
    return publicShareRedirectResponse(`${redirectOrigin}/${parsed.data}`)
  }
  if (!parsed.success) return renderPublicPageUnavailableResponse(404)

  const rateKey = await publicPageOpenRateKey(c.req.raw, isProductionMode(c.env))
  const rate = await checkRateLimit(c.env, "community:publicPageOpen", rateKey)
  if (!rate.allowed) {
    return renderPublicPageRateLimitedResponse(rate.retryAfterSec)
  }

  const db = getDb(c.env.DB)
  const page = await queries.communityPage.getPageByPublicShareToken(db, parsed.data)
  if (!page || !page.publicShareToken) return renderPublicPageUnavailableResponse(404)

  if (isDocBackedPageType(page.type)) {
    if (!c.env.COMMUNITY_MEDIA) return renderPublicPageUnavailableResponse(503)
    const [head, themeHead, stateRow] = await Promise.all([
      headDocMetadataFromR2(c.env, page.id),
      page.type === "slides" ? headPageThemeCssFromR2(c.env, page.id) : Promise.resolve(null),
      page.type === "dashboard" ? queries.communityPage.getPageState(db, page.id) : Promise.resolve(null),
    ])
    if (!head) return renderPublicPageUnavailableResponse(404)
    const stateVer = stateRow?.version ?? 0
    const buildEtag = (base: string) =>
      page.type === "slides"
        ? buildSlideCompositeEtag(base, themeHead?.sha256)
        : page.type === "dashboard" ? `${base}:v${stateVer}` : base
    const compositeEtag = buildEtag(head.etag)
    if (matchesIfNoneMatch(c.req.header("if-none-match"), compositeEtag)) {
      return new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": "private, no-cache",
          ...(page.type === "dashboard" ? { "Referrer-Policy": "no-referrer" } : {}),
          ETag: `"${compositeEtag}"`,
        },
      })
    }
    const cacheVariant = `${page.type}:${compositeEtag}:${page.title}`
    const cachedDoc = await matchPublicDocEdgeCache(parsed.data, cacheVariant)
    if (cachedDoc) return cachedDoc
    const [stored, themeCss] = await Promise.all([
      readDocFromR2(c.env, page.id),
      themeHead ? readPageThemeCssFromR2(c.env, page.id) : Promise.resolve(null),
    ])
    if (!stored) return renderPublicPageUnavailableResponse(404)
    const storedEtag = buildEtag(stored.etag)
    let response: Response
    if (page.type === "dashboard") {
      const parsedDash = parseDashboardContent(stored.markdown)
      if (!parsedDash.ok) return renderPublicPageUnavailableResponse(503)
      const docUpdatedAt = stored.updatedAt ?? page.createdAt
      const liveEnv = stateRow
        ? { state: parseStoredPageState(stateRow.stateJson), version: stateRow.version, updatedAt: stateRow.updatedAt ?? null }
        : null
      const freshLive = isDashboardStateFresh(liveEnv, docUpdatedAt) ? liveEnv : null
      response = renderPublicDashboardResponse({
        title: page.title,
        content: freshLive ? mergeDashboardLiveState(parsedDash.data, freshLive.state) : parsedDash.data,
        updatedAt: freshLive?.updatedAt ?? docUpdatedAt,
        etag: storedEtag,
      })
    } else {
      response = page.type === "slides"
        ? renderPublicSlidesResponse({
            token: parsed.data,
            title: page.title,
            markdown: stored.markdown,
            ...(themeCss ? { themeCss } : {}),
            etag: storedEtag,
          })
        : renderPublicDocResponse({
            title: page.title,
            markdown: stored.markdown,
            updatedAt: stored.updatedAt ?? page.createdAt,
            etag: stored.etag,
          })
    }
    await putPublicDocEdgeCache(parsed.data, response, `${page.type}:${storedEtag}:${page.title}`)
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
}).get("/:token/assets/:name", async (c) => {
  const token = c.req.param("token")
  const name = c.req.param("name")
  const parsed = AlookPagePublicTokenSchema.safeParse(token)
  const redirectOrigin = resolveExternalPublicShareOrigin(
    c.env.ALOOK_PUBLIC_SHARE_ORIGIN,
    c.req.url,
  )
  if (redirectOrigin) {
    if (!parsed.success || !isSafeSlideAssetName(name)) {
      return new Response("Not found\n", {
        status: 404,
        headers: PUBLIC_SHARE_PLAIN_NOT_FOUND_HEADERS,
      })
    }
    return publicShareRedirectResponse(
      `${redirectOrigin}/${parsed.data}/assets/${encodeURIComponent(name)}`,
    )
  }
  const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "private, no-store" } })
  if (!parsed.success || !isSafeSlideAssetName(name)) return notFound()
  const cachedAsset = await matchPublicSlideAssetEdgeCache(parsed.data, name)
  if (cachedAsset) {
    const cachedEtag = cachedAsset.headers.get("etag")
    if (cachedEtag && matchesIfNoneMatch(c.req.header("if-none-match"), normalizeDocEtag(cachedEtag))) {
      await cachedAsset.body?.cancel().catch(() => {})
      return new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": "private, no-cache",
          ETag: cachedEtag,
          "X-Content-Type-Options": "nosniff",
        },
      })
    }
    return cachedAsset
  }
  const rateKey = await publicPageOpenRateKey(c.req.raw, isProductionMode(c.env))
  const rate = await checkRateLimit(c.env, "community:publicPageAsset", rateKey)
  if (!rate.allowed) {
    return new Response("Too many requests", {
      status: 429,
      headers: { "Cache-Control": "private, no-store", "Retry-After": String(rate.retryAfterSec) },
    })
  }
  const db = getDb(c.env.DB)
  const page = await queries.communityPage.getPageByPublicShareToken(db, parsed.data)
  if (!page || !page.publicShareToken || page.type !== "slides") return notFound()
  const response = await servePageAssetResponse(
    c.req.raw,
    c.env,
    page.id,
    name,
    "private, no-cache",
    notFound,
  )
  const cacheWrite = putPublicSlideAssetEdgeCache(parsed.data, name, response)
  const executionCtx = tryGetExecutionCtx(c)
  if (executionCtx) {
    executionCtx.waitUntil(cacheWrite)
  } else {
    await cacheWrite
  }
  return response
})
