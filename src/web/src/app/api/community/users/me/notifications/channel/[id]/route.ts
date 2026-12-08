import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { queries } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { broadcastNotificationPolicyRevision, parseNotificationLevelBody } from "@/lib/middleware/route-guards"
import { requireMessageSurfaceAccess } from "@/lib/community/server/permissions.server"

export const PUT = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireMessageSurfaceAccess(db, channelId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const [level, bodyErr] = await parseNotificationLevelBody(req)
  if (bodyErr) return bodyErr

  const result = await queries.communityNotificationSetting.setChannelLevel(db, {
    userId: ctx.userId,
    channelId,
    level,
    actorKind: "human",
  })
  await broadcastNotificationPolicyRevision(ctx.userId, result.readStateRevision)

  return writeJSON(result.setting)
})

export const DELETE = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireMessageSurfaceAccess(db, channelId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const result = await queries.communityNotificationSetting.removeChannelOverride(db, {
    userId: ctx.userId,
    channelId,
    actorKind: "human",
  })
  await broadcastNotificationPolicyRevision(ctx.userId, result.readStateRevision)

  return new Response(null, { status: 204 })
})
