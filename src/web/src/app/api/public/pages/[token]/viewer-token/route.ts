// Kept on alook-web until alook.page/api/public/pages/* routes to alook-api in Cloudflare.
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { AlookPagePublicTokenSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { NextResponse, type NextRequest } from "next/server"
import { getPrimaryDb } from "@/lib/db"
import { issuePublicPageViewer, pageHostOrigin } from "@alook/shared/page-viewer"
import { checkRateLimit } from "@/lib/rate-limit"

const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
}

function clientIp(req: NextRequest): string {
  const cf = req.headers.get("cf-connecting-ip")?.trim()
  if (cf) return cf
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
  return forwarded || "unknown"
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ token: string }> },
) {
  const { token } = await context.params
  const parsed = AlookPagePublicTokenSchema.safeParse(token)
  if (!parsed.success) return NextResponse.json({ error: "Page not found" }, { status: 404, headers })
  const { env } = await getCloudflareContext({ async: true })
  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (!origin || !env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32) {
    return NextResponse.json({ error: "Page host unavailable" }, { status: 503, headers })
  }
  const rateKey = `public:${await queries.communityPage.publicShareTokenHash(parsed.data)}:${clientIp(req)}`
  const rate = await checkRateLimit(env, "community:pageOpen", rateKey)
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Too many Page opens" },
      { status: 429, headers: { ...headers, "Retry-After": String(rate.retryAfterSec) } },
    )
  }
  const result = await issuePublicPageViewer(getPrimaryDb(env.DB), parsed.data, origin, Date.now(), {
    serviceKey: env.ALOOK_PAGE_SERVICE_KEY,
    pageHost: env.ALOOK_PAGE_HOST,
  })
  if (!result) return NextResponse.json({ error: "Page not found" }, { status: 404, headers })
  if ("unavailable" in result) return NextResponse.json({ error: "Page host unavailable" }, { status: 503, headers })
  return NextResponse.json(result, { headers })
}
