import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { queries } from "@alook/shared/db"
import { getDb } from "@/lib/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { resolveNotificationSettingByRef } from "@/lib/community/server/notification-settings.server"

export const GET = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const db = getDb(ctx.env.DB)
  const userId = ctx.actor.userId
  const ref = req.nextUrl.searchParams.get("ref")

  if (ref !== null) {
    const resolved = await resolveNotificationSettingByRef(db, userId, ref)
    if (!resolved.ok) return resolved.response
    return writeJSON(resolved.result)
  }

  if (ctx.actor.kind === "bot") {
    return writeError("forbidden: bots must specify a ref query param", 403)
  }

  const settings = await queries.communityNotificationSetting.getSettings(db, userId)
  return writeJSON(settings)
})
