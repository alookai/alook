import {
  broadcastToUserSafe,
  fanOutToChannel,
  publishServerMemberLeaves,
} from "@/lib/community/server/fanout.server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeError } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { isServerOwner, parseNameAndTag, WS_EVENTS } from "@alook/shared"

import { requireServerMember } from "@/lib/community/server/permissions.server"

const REF_PLACEHOLDER_ID = "resolve"

export const POST = withAuth(communityActorPolicy({ allowInactiveBot: true }), async (req, ctx) => {
  const pathServerId = ctx.params?.id
  if (!pathServerId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const userId = ctx.actor.userId
  let serverId = pathServerId

  if (ctx.actor.kind === "bot") {
    if (pathServerId !== REF_PLACEHOLDER_ID) {
      return writeError("bots must leave a server by handle", 403)
    }
    const serverRef = req.nextUrl.searchParams.get("server")
    if (!serverRef) return writeError("missing server query param", 400)
    if (!parseNameAndTag(serverRef)) {
      return writeError("invalid server handle, expected name#0042", 400)
    }
    const servers = await queries.communityServer.resolveServerByNameForMember(db, userId, serverRef)
    if (servers.length === 0) return writeError(`server not found: ${serverRef}`, 404)
    serverId = servers[0]!.id
  }

  // Verify user is a member
  const auth = await requireServerMember(db, serverId, userId)
  if (!auth.ok) return writeError(auth.error, auth.status)
  const member = auth.value

  // Owner cannot leave (must delete server instead)
  if (isServerOwner(member.role)) {
    return writeError("owner cannot leave the server, delete it instead", 400)
  }

  // Owner-leaves-server cascade: their live bots that are members of this
  // server are removed too. See §Owner-leaves-server cascade in plan.
  const botIdsToCascade = await queries.communityMember.listOwnerBotsInServer(
    db,
    serverId,
    userId,
  )

  const removed = await queries.communityMember.removeMemberAndOwnerBots(
    db,
    member.id,
    serverId,
    userId,
    botIdsToCascade,
  )
  if (!removed) return writeError("member not found", 404)

  const updatedAt = new Date().toISOString()
  const removedFollows = removed.removedBotFollows ?? []
  await Promise.all([
    publishServerMemberLeaves(serverId, [userId, ...botIdsToCascade]),
    ...(ctx.actor.kind === "human"
      ? [broadcastToUserSafe(userId, { type: WS_EVENTS.SERVER_RAIL_CHANGED })]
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
