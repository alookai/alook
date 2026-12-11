import type { NextRequest } from "next/server"
import { queries, withD1Retry } from "@alook/shared"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeFollowingBotsByChannel } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const rows = await withD1Retry(
    () => queries.communityBotFollow.listFollowingBotsForUserDms(db, ctx.userId),
    { route: "community/dms/following-bots:list" },
  )
  return writeFollowingBotsByChannel(rows)
})
