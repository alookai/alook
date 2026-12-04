import { withAuth } from "@/lib/middleware/auth-policy"
import { NextResponse } from "next/server"
import { queries, withD1Retry } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { machineAuthPolicy } from "@/lib/middleware/community-daemon-auth"

export const GET = withAuth(machineAuthPolicy, async (req, ctx) => {
  const rawBotId = req.nextUrl.searchParams.get("botId")
  const botId = rawBotId?.trim() || undefined
  if (rawBotId !== null && !botId) {
    return NextResponse.json({ error: "invalid botId" }, { status: 400 })
  }
  const db = getPrimaryDb(ctx.env.DB)
  const follows = await withD1Retry(
    () => queries.communityBotFollow.listBotChannelFollowsForMachine(db, ctx.machineId, { botId }),
    { route: "community/daemon/follow" },
  )
  return NextResponse.json({ follows })
})
