import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { queries } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { broadcastNotificationPolicyRevision, parseNotificationLevelBody } from "@/lib/middleware/route-guards"
import { requireServerMember } from "@/lib/community/server/permissions.server"

export const PUT = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerMember(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const [level, bodyErr] = await parseNotificationLevelBody(req)
  if (bodyErr) return bodyErr

  const result = await queries.communityNotificationSetting.setServerLevel(db, {
    userId: ctx.userId,
    serverId,
    level,
    actorKind: "human",
  })
  await broadcastNotificationPolicyRevision(ctx.userId, result.readStateRevision)

  return writeJSON(result.setting)
})

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerMember(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const result = await queries.communityNotificationSetting.removeServerOverride(db, {
    userId: ctx.userId,
    serverId,
    actorKind: "human",
  })
  await broadcastNotificationPolicyRevision(ctx.userId, result.readStateRevision)

  return writeJSON({ ok: true, deleted: Boolean(result.setting) })
})
