import { NextRequest } from "next/server"
import { DAILY_TOKEN_USAGE_WINDOW_DAYS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { withAuth } from "@/lib/middleware/auth-policy"
import { writeJSON } from "@/lib/middleware/helpers"

function parseDaysParam(raw: string | null): number {
  if (!raw) return DAILY_TOKEN_USAGE_WINDOW_DAYS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return DAILY_TOKEN_USAGE_WINDOW_DAYS
  return Math.min(DAILY_TOKEN_USAGE_WINDOW_DAYS, Math.max(1, parsed))
}

export const GET = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const days = parseDaysParam(req.nextUrl.searchParams.get("days"))
  const usage = await queries.communityWorkThread.getWorkThreadDailyUsage(
    getDb(ctx.env.DB),
    ctx.userId,
    { days },
  )
  return writeJSON(usage)
})
