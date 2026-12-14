import {
  broadcastToUserSafe,
  fanOutToChannel,
  fanOutToServerMembers,
  publishServerMemberLeaves,
} from "@/lib/community/server/fanout.server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { canManageServer, isServerOwner, isAssignableRole, ASSIGNABLE_ROLES, WS_EVENTS } from "@alook/shared"
import { requireServerAdmin } from "@/lib/community/server/permissions.server"

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  const memberId = ctx.params?.memberId
  if (!serverId) return writeError("missing server id", 400)
  if (!memberId) return writeError("missing member id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerAdmin(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)
  const caller = auth.value!

  const [body, bodyErr] = await parseJsonBody<{ role?: string }>(req)
  if (bodyErr) return bodyErr

  if (!isAssignableRole(body.role)) {
    return writeError(`role must be one of: ${ASSIGNABLE_ROLES.join(", ")}`, 400)
  }

  if (memberId === caller.id) {
    return writeError("cannot change your own role", 400)
  }

  // Scope to the target server's members so cross-server memberId can never
  // be modified through this endpoint.
  const target = await queries.communityMember.getMemberById(db, memberId, { serverId })
  if (!target) return writeError("member not found", 404)

  if (isServerOwner(target.role)) {
    return writeError("cannot change the owner's role", 403)
  }
  // An admin cannot change another admin's role unless they are the owner —
  // otherwise an admin could demote a peer admin and then kick them.
  if (canManageServer(target.role) && !isServerOwner(caller.role)) {
    return writeError("only the owner can change an admin's role", 403)
  }

  const updated = await queries.communityMember.updateRole(db, memberId, body.role)
  if (!updated) return writeError("member not found", 404)

  void fanOutToServerMembers(serverId, {
    type: WS_EVENTS.MEMBER_UPDATE,
    serverId,
    memberId,
    changes: { role: body.role },
  })

  return writeJSON(updated)
})

export const DELETE = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const serverId = ctx.params?.id
  const memberId = ctx.params?.memberId
  if (!serverId) return writeError("missing server id", 400)
  if (!memberId) return writeError("missing member id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerAdmin(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)
  const caller = auth.value!

  if (memberId === caller.id) {
    return writeError("cannot kick yourself, use leave instead", 400)
  }

  const target = await queries.communityMember.getMemberById(db, memberId, { serverId })
  if (!target) return writeError("member not found", 404)

  if (isServerOwner(target.role)) {
    return writeError("cannot kick the server owner", 403)
  }
  // An admin cannot kick another admin unless they are the owner.
  if (canManageServer(target.role) && !isServerOwner(caller.role)) {
    return writeError("only the owner can remove an admin", 403)
  }

  // Kick semantics differ by target type:
  //   - Kicking a bot: remove ONLY that bot's member row. No owner cascade.
  //   - Kicking a human: cascade removes owner's live bots that are members.
  const targetInternal = await queries.user.getUserInternal(db, target.userId)
  const targetIsBot = targetInternal?.isBot === true

  let botIdsToCascade: string[] = []
  if (!targetIsBot) {
    botIdsToCascade = await queries.communityMember.listOwnerBotsInServer(
      db,
      serverId,
      target.userId,
    )
  }

  const removed = await queries.communityMember.removeMemberAndOwnerBots(
    db,
    memberId,
    serverId,
    target.userId,
    botIdsToCascade,
  )
  if (!removed) return writeError("member not found", 404)

  const updatedAt = new Date().toISOString()
  const removedFollows = removed.removedBotFollows ?? []
  await Promise.all([
    publishServerMemberLeaves(serverId, [target.userId, ...botIdsToCascade]),
    ...(!targetIsBot
      ? [broadcastToUserSafe(target.userId, { type: WS_EVENTS.SERVER_RAIL_CHANGED })]
      : []),
    ...removedFollows.map((follow) =>
      fanOutToChannel(follow.channelId, {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: follow.channelId,
        serverId: follow.serverId,
        botId: follow.botId,
        state: "unfollowed",
        updatedAt,
      })
    ),
  ])

  return new Response(null, { status: 204 })
})
