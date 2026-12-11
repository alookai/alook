import type { NextRequest } from "next/server"
import { queries, withD1Retry } from "@alook/shared"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError } from "@/lib/middleware/helpers"
import { writeFollowingBotsByChannel } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { requireServerMember } from "@/lib/community/server/permissions.server"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const access = await requireServerMember(db, serverId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)

  const rows = await withD1Retry(
    () => queries.communityBotFollow.listFollowingBotsForServer(db, serverId, ctx.userId),
    { route: "community/servers/following-bots:list" },
  )
  return writeFollowingBotsByChannel(rows)
})
