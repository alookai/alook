import { AlookPagePublicTokenSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { isStatefulPageType } from "@alook/shared/doc-storage"
import { Hono } from "hono"
import { getDb, getPrimaryDb } from "../services/db"
import { issuePublicPageViewer, pageHostOrigin } from "@alook/shared/page-viewer"
import { checkRateLimit } from "../services/rate-limit"
import { isProductionMode, resolveRateLimitIpKey } from "../services/request-security"
import type { AppEnv } from "../types"
import { parseStoredPageState } from "./pages-interactive"

const PUBLIC_VIEWER_HEADERS = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
}

export const publicPagesRoutes = new Hono<AppEnv>()
  .get("/:token/state", async (c) => {
    const parsed = AlookPagePublicTokenSchema.safeParse(c.req.param("token"))
    if (!parsed.success) return Response.json({ error: "Page not found" }, { status: 404, headers: PUBLIC_VIEWER_HEADERS })
    const rateKey = `public-ip:${await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))}`
    const rate = await checkRateLimit(c.env, "community:publicPageState", rateKey)
    if (!rate.allowed) return Response.json({ error: "Too many requests" }, { status: 429, headers: { ...PUBLIC_VIEWER_HEADERS, "Retry-After": String(rate.retryAfterSec) } })
    const db = getDb(c.env.DB)
    const page = await queries.communityPage.getPageByPublicShareToken(db, parsed.data)
    if (!page || !page.publicShareToken || !isStatefulPageType(page.type)) {
      return Response.json({ error: "Page not found" }, { status: 404, headers: PUBLIC_VIEWER_HEADERS })
    }
    const row = await queries.communityPage.getPageState(db, page.id)
    return Response.json({ state: parseStoredPageState(row?.stateJson), version: row?.version ?? 0, updatedAt: row?.updatedAt ?? null }, { headers: PUBLIC_VIEWER_HEADERS })
  })
  .post("/:token/viewer-token", async (c) => {
  const token = c.req.param("token")
  const parsed = AlookPagePublicTokenSchema.safeParse(token)
  if (!parsed.success) {
    return Response.json({ error: "Page not found" }, { status: 404, headers: PUBLIC_VIEWER_HEADERS })
  }
  const origin = pageHostOrigin(c.env.ALOOK_PAGE_ORIGIN)
  if (
    !origin
    || !c.env.ALOOK_PAGE_SERVICE_KEY
    || Buffer.byteLength(c.env.ALOOK_PAGE_SERVICE_KEY) < 32
  ) {
    return Response.json(
      { error: "Page host unavailable" },
      { status: 503, headers: PUBLIC_VIEWER_HEADERS },
    )
  }
  const rateKey = `public-ip:${await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))}`
  const rate = await checkRateLimit(c.env, "community:publicPageOpen", rateKey)
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many Page opens" },
      {
        status: 429,
        headers: { ...PUBLIC_VIEWER_HEADERS, "Retry-After": String(rate.retryAfterSec) },
      },
    )
  }
  const result = await issuePublicPageViewer(
    getPrimaryDb(c.env.DB),
    parsed.data,
    origin,
    Date.now(),
    {
      serviceKey: c.env.ALOOK_PAGE_SERVICE_KEY,
      pageHost: c.env.ALOOK_PAGE_HOST,
      nodeEnv: c.env.NODE_ENV,
    },
  )
  if (!result) {
    return Response.json({ error: "Page not found" }, { status: 404, headers: PUBLIC_VIEWER_HEADERS })
  }
  if ("unavailable" in result) {
    return Response.json(
      { error: "Page host unavailable" },
      { status: 503, headers: PUBLIC_VIEWER_HEADERS },
    )
  }
  return Response.json(result, { headers: PUBLIC_VIEWER_HEADERS })
})
