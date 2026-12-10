import { AlookPageSourceSchema, readBoundedJsonRequest } from "@alook/shared"
import { NextResponse } from "next/server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { getDb, getPrimaryDb } from "@/lib/db"
import { issuePageViewer, pageHostOrigin } from "@/lib/community/server/page-viewer.server"
import { checkRateLimit } from "@/lib/rate-limit"

export const POST = withAuth(humanAuthPolicy, async (req, ctx) => {
  const origin = pageHostOrigin(ctx.env.ALOOK_PAGE_ORIGIN)
  if (!origin || !ctx.env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(ctx.env.ALOOK_PAGE_SERVICE_KEY) < 32) return NextResponse.json({ error: "Page host unavailable" }, { status: 503 })
  const [rate, raw] = await Promise.all([
    checkRateLimit(ctx.env, "community:pageOpen", ctx.userId),
    readBoundedJsonRequest(req, 2048),
  ])
  if (!rate.allowed) return NextResponse.json({ error: "Too many Page opens" }, { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } })
  const body = AlookPageSourceSchema.safeParse(raw.ok ? raw.value : null)
  if (!body.success) return NextResponse.json({ error: "Invalid Page source" }, { status: 400 })
  const readDb = getDb(ctx.env.DB)
  const primaryDb = getPrimaryDb(ctx.env.DB)
  const result = await issuePageViewer(
    readDb,
    ctx.params!.id!,
    ctx.userId,
    origin,
    Date.now(),
    body.data.sourceMessageId,
    {
      serviceKey: ctx.env.ALOOK_PAGE_SERVICE_KEY,
      pageHost: ctx.env.ALOOK_PAGE_HOST,
      fallbackDb: primaryDb,
    },
  )
  if (result && "unavailable" in result) {
    return NextResponse.json({ error: "Page host unavailable" }, {
      status: 503, headers: { "Cache-Control": "private, no-store" },
    })
  }
  return NextResponse.json(result ?? { error: "Page not found" }, {
    status: result ? 200 : 404, headers: { "Cache-Control": "private, no-store" },
  })
})
