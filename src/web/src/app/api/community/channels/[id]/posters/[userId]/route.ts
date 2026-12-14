import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { evaluateChannelCapability, isGroupDm, isThread, resolveChannelPermission, WS_EVENTS, CommunityResourceWsEventSchema } from "@alook/shared"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"
import { fanOutToChannel, fanOutToServerMembers, fanOutToUsers } from "@/lib/community/server/fanout.server"

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  const targetUserId = ctx.params?.userId
  if (!channelId) return writeError("missing channel id", 400)
  if (!targetUserId) return writeError("missing user id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const access = await requireChannelAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)

  const channel = access.value.channel
  if (!channel.serverId || channel.parentChannelId || isGroupDm(channel.type) || isThread(channel.type)) {
    return writeError("posters are only supported on top-level server channels", 400)
  }

  const canManage = evaluateChannelCapability(
    { userId: ctx.userId, role: access.value.member.role },
    "channel.manage_posting_policy",
    {
      isPrivate: access.value.isPrivate,
      isCreator: access.value.isCreator,
      isChannelMember: true,
      postingPolicy: channel.postingPolicy,
    },
  )
  if (!canManage) return writeError("admin permission required", 403)

  const targetMembers = await queries.communityMember.getMembersByUserIds(db, channel.serverId, [targetUserId])
  const targetMember = targetMembers[0]
  const targetIsBot = Boolean(targetMember?.userIsBot)
  const resultingPermission = targetMember
    ? resolveChannelPermission(
        { postingPolicy: channel.postingPolicy, botDefaultPermission: channel.botDefaultPermission },
        { userId: targetUserId, role: targetMember.role, isBot: targetIsBot },
        null,
      )
    : "none"

  const cleared = await queries.communityChannel.clearChannelPermissionOverride(db, {
    channelId: channel.id,
    userId: targetUserId,
    targetIsBot,
    resultingPermission,
    onlyRelation: "poster",
  })
  if (!cleared.removed) {
    return writeError("poster grant not found", 404)
  }

  const event = CommunityResourceWsEventSchema.parse({
    type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
    serverId: channel.serverId,
    channelId: channel.id,
    userId: targetUserId,
    present: false,
  })
  const permEvent = CommunityResourceWsEventSchema.parse({
    type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
    serverId: channel.serverId,
    channelId: channel.id,
    userId: targetUserId,
    permission: null,
  })
  if (access.value.isPrivate) {
    await fanOutToChannel(channel.id, event)
    await fanOutToChannel(channel.id, permEvent)
    if (resultingPermission === "none") {
      await fanOutToUsers([targetUserId], permEvent)
    }
  } else {
    await fanOutToServerMembers(channel.serverId, event)
    await fanOutToServerMembers(channel.serverId, permEvent)
  }

  if (cleared.removedFollows.length > 0) {
    const now = new Date().toISOString()
    for (const follow of cleared.removedFollows) {
      void fanOutToChannel(follow.channelId, {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: follow.channelId,
        serverId: follow.serverId,
        botId: follow.botId,
        state: "unfollowed",
        updatedAt: now,
      })
    }
  }

  return writeJSON({ ok: true, channelId: channel.id, userId: targetUserId })
})
