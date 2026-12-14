import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { broadcastNotificationPolicyRevision, parseNotificationLevelBody } from "@/lib/middleware/route-guards"
import { requireMessageSurfaceAccess } from "@/lib/community/server/permissions.server"
import {
  buildChannelNotificationSettingResult,
  resolveBotChannelId,
} from "@/lib/community/server/notification-settings.server"

export const PUT = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const pathChannelId = ctx.params?.id
  if (!pathChannelId) return writeError("missing channel id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const userId = ctx.actor.userId
  let channelId = pathChannelId
  let botRef: string | null = null

  if (ctx.actor.kind === "bot") {
    const resolved = await resolveBotChannelId(db, userId, pathChannelId, req.nextUrl.searchParams.get("ref"))
    if (!resolved.ok) return resolved.response
    channelId = resolved.channelId
    botRef = resolved.ref
  }

  const auth = await requireMessageSurfaceAccess(db, channelId, userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const [level, bodyErr] = await parseNotificationLevelBody(req)
  if (bodyErr) return bodyErr

  const result = await queries.communityNotificationSetting.setChannelLevel(db, {
    userId,
    channelId,
    level,
    actorKind: ctx.actor.kind,
  })
  if (ctx.actor.kind === "human") {
    await broadcastNotificationPolicyRevision(userId, result.readStateRevision)
    return writeJSON(result.setting)
  }

  return writeJSON(await buildChannelNotificationSettingResult(db, userId, botRef!, auth.value.channel))
})

export const DELETE = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const pathChannelId = ctx.params?.id
  if (!pathChannelId) return writeError("missing channel id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const userId = ctx.actor.userId
  let channelId = pathChannelId
  let botRef: string | null = null

  if (ctx.actor.kind === "bot") {
    const resolved = await resolveBotChannelId(db, userId, pathChannelId, req.nextUrl.searchParams.get("ref"))
    if (!resolved.ok) return resolved.response
    channelId = resolved.channelId
    botRef = resolved.ref
  }

  const auth = await requireMessageSurfaceAccess(db, channelId, userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const result = await queries.communityNotificationSetting.removeChannelOverride(db, {
    userId,
    channelId,
    actorKind: ctx.actor.kind,
  })
  if (ctx.actor.kind === "human") {
    await broadcastNotificationPolicyRevision(userId, result.readStateRevision)
    return new Response(null, { status: 204 })
  }

  return writeJSON(await buildChannelNotificationSettingResult(db, userId, botRef!, auth.value.channel))
})
