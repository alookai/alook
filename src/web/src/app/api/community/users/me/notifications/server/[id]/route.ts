import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { broadcastNotificationPolicyRevision, parseNotificationLevelBody } from "@/lib/middleware/route-guards"
import { requireServerMember } from "@/lib/community/server/permissions.server"
import {
  buildServerNotificationSettingResult,
  resolveBotServerId,
} from "@/lib/community/server/notification-settings.server"

export const PUT = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const pathServerId = ctx.params?.id
  if (!pathServerId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const userId = ctx.actor.userId
  let serverId = pathServerId
  let botServerRef: string | null = null

  if (ctx.actor.kind === "bot") {
    const resolved = await resolveBotServerId(db, userId, pathServerId, req.nextUrl.searchParams.get("server"))
    if (!resolved.ok) return resolved.response
    serverId = resolved.serverId
    botServerRef = resolved.serverRef
  }

  const auth = await requireServerMember(db, serverId, userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const [level, bodyErr] = await parseNotificationLevelBody(req)
  if (bodyErr) return bodyErr

  const result = await queries.communityNotificationSetting.setServerLevel(db, {
    userId,
    serverId,
    level,
    actorKind: ctx.actor.kind,
  })
  if (ctx.actor.kind === "human") {
    await broadcastNotificationPolicyRevision(userId, result.readStateRevision)
    return writeJSON(result.setting)
  }

  return writeJSON(await buildServerNotificationSettingResult(db, userId, `/${botServerRef!}`, serverId))
})

export const DELETE = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const pathServerId = ctx.params?.id
  if (!pathServerId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const userId = ctx.actor.userId
  let serverId = pathServerId
  let botServerRef: string | null = null

  if (ctx.actor.kind === "bot") {
    const resolved = await resolveBotServerId(db, userId, pathServerId, req.nextUrl.searchParams.get("server"))
    if (!resolved.ok) return resolved.response
    serverId = resolved.serverId
    botServerRef = resolved.serverRef
  }

  const auth = await requireServerMember(db, serverId, userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const result = await queries.communityNotificationSetting.removeServerOverride(db, {
    userId,
    serverId,
    actorKind: ctx.actor.kind,
  })
  if (ctx.actor.kind === "human") {
    await broadcastNotificationPolicyRevision(userId, result.readStateRevision)
    return writeJSON({ ok: true, deleted: Boolean(result.setting) })
  }

  return writeJSON(await buildServerNotificationSettingResult(db, userId, `/${botServerRef!}`, serverId))
})
