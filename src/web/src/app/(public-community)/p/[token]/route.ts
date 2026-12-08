import { getCloudflareContext } from "@opennextjs/cloudflare"
import { AlookPagePublicTokenSchema, queries } from "@alook/shared"
import type { NextRequest } from "next/server"
import { getDb } from "@/lib/db"
import { issuePublicPageViewer, pageHostOrigin } from "@/lib/community/server/page-viewer.server"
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
  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (!origin || !env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32) {
    return renderPublicPageUnavailableResponse(503)
  }

  const rateKey = `public:${await queries.communityPage.publicShareTokenHash(parsed.data)}:${clientIp(req)}`
  const rate = await checkRateLimit(env, "community:pageOpen", rateKey)
  if (!rate.allowed) {
    return renderPublicPageRateLimitedResponse(rate.retryAfterSec)
  }

  const result = await issuePublicPageViewer(getDb(env.DB), parsed.data, origin, Date.now(), {
    serviceKey: env.ALOOK_PAGE_SERVICE_KEY,
    publicShareOrigin: env.ALOOK_PUBLIC_SHARE_ORIGIN,
    pageHost: env.ALOOK_PAGE_HOST,
    skipLegacyTicket: true,
  })
  if (!result) return renderPublicPageUnavailableResponse(404)

  return renderPublicPageResponse({
    token: parsed.data,
    title: result.title,
    pageOrigin: origin,
    directUrl: result.directUrl ?? null,
    contentOrigin: result.contentOrigin ?? null,
    openAction: result.openAction ?? null,
    openAssertion: result.openAssertion ?? null,
    embedUrl: result.embedUrl,
  })
}
