import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeError } from "@/lib/middleware/helpers"
import { resolveChannelLeaveTarget } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import {
  queries,
  WS_EVENTS,
  evaluateChannelCapability,
  isGroupDm,
  isThread,
  normalizeChannelBotAccessPolicy,
} from "@alook/shared"
import { broadcastToUserSafe, fanOutToServerMembers } from "@/lib/community/server/fanout.server"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"
import { postGroupDmSystemMessage } from "@/lib/community/server/group-dm.server"
import { postChannelSystemMessage } from "@/lib/community/server/message-send.server"

/**
 * Remove a member from a private access unit (channel).
 *   - Self-leave: any member may remove THEMSELVES (drop their own access).
 *   - Remove others: CREATOR only (add is open to members, but evicting someone
 *     else is the creator's call; admins have no content privilege here).
 *   - A creator may self-leave after deterministic creator handoff. Removing
 *     another current creator remains out of scope.
 */
export const DELETE = withAuth(communityActorPolicy({ allowInactiveBot: true }), async (req: NextRequest, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const [target, targetErr] = await resolveChannelLeaveTarget(db, req, ctx.actor, ctx.params?.id, ctx.params?.userId)
  if (targetErr) return targetErr
  const { channelId, targetUserId } = target

  const access = await requireChannelAccess(db, channelId, ctx.actor.userId)
  if (!access.ok) return writeError(access.error, access.status)

  const channel = access.value.channel
  const isGroup = isGroupDm(channel.type)

  const botAccessPolicy = normalizeChannelBotAccessPolicy(channel.botAccessPolicy)
  const isRestrictedPublic = !isGroup && !access.value.isPrivate && botAccessPolicy !== "all"

  if (isThread(channel.type) || channel.parentMessageId) {
    return writeError("threads inherit their parent's members — remove participants instead", 400)
  }
  if (!isGroup && !access.value.isPrivate && !isRestrictedPublic) {
    return writeError("public channels cannot be left independently — leave the server instead", 400)
  }
  const isSelf = targetUserId === ctx.actor.userId
  if (isRestrictedPublic) {
    const [targetUserRecord] = await queries.user.getUsersByIdsInternal(db, [targetUserId])
    if (!targetUserRecord?.isBot) {
      return writeError("Human members cannot be removed from a public channel", 400)
    }
    const canRemove = evaluateChannelCapability(
      {
        userId: ctx.actor.userId,
        role: access.value.member.role,
        isBot: ctx.actor.kind === "bot",
      },
      "channel.remove_member",
      {
        isPrivate: false,
        isCreator: access.value.isCreator,
        isChannelMember: access.value.isChannelMember,
        isTopLevel: true,
        botAccessPolicy,
        targetUserId,
        targetIsBot: true,
        targetOwnerUserId: targetUserRecord.ownerUserId,
      },
    )
    if (!canRemove) return writeError("forbidden", 403)
  } else {
    if (channel.creatorId === targetUserId && !isSelf) {
      return writeError(isGroup ? "can't remove the group owner" : "can't remove the channel creator", 400)
    }
    // Self-leave is always allowed; removing anyone else is creator-only.
    if (!isSelf && !access.value.isCreator) return writeError("forbidden", 403)
  }

  let cascadedBots: Array<{ userId: string; name: string }> = []
  if (!isGroup && access.value.isPrivate && channel.serverId) {
    const targetServerMember = await queries.communityMember.getMember(db, channel.serverId, targetUserId)
    if (targetServerMember && !targetServerMember.allowBotInPrivateWithoutOwner) {
      cascadedBots = await queries.communityMember.listOwnerBotsInPrivateChannel(
        db,
        channel.serverId,
        channelId,
        targetUserId,
      )
    }
  }
  const result = await queries.communityChannel.deleteChannelMemberAndChildParticipants(
    db,
    channelId,
    targetUserId,
    {
      requireSurvivingHuman: !isRestrictedPublic && ctx.actor.kind === "human" && isSelf,
      ...(cascadedBots.length > 0 ? { extraBotUserIds: cascadedBots.map((bot) => bot.userId) } : {}),
    },
  )
  if (result.status === "last-human") {
    return writeError(
      isGroup
        ? "You are the last human member of this group — dissolve the group instead"
        : "You are the last human member of this private channel — delete the channel instead",
      isGroup ? 400 : 409,
    )
  }
  if (result.status === "not-found") return writeError("member not found", 404)

  const targetUser = (isGroup || (result.removedBotUserIds && result.removedBotUserIds.length > 0))
    ? (await queries.user.getUsersByIds(db, [targetUserId]))[0]
    : undefined
  // Notify the removed user (drop the channel) plus the remaining audience.
  const recipients = isRestrictedPublic
    ? []
    : await queries.communityChannel.getPrivateChannelAudienceUserIds(db, channelId)
  const newCreatorId = isGroup && channel.creatorId === targetUserId
    ? (await queries.communityChannel.getChannel(db, channelId))?.creatorId ?? null
    : null
  if (isGroup && recipients.length > 0) {
    const targetName = targetUser?.name || "A member"
    let sysText = isSelf ? `${targetName} left the group` : `Removed ${targetName} from the group`
    if (newCreatorId && newCreatorId !== targetUserId) {
      const [newOwner] = await queries.user.getUsersByIds(db, [newCreatorId])
      if (newOwner?.name) {
        sysText += ` (${newOwner.name} is now the group owner)`
      }
    }
    await postGroupDmSystemMessage(db, {
      channelId,
      authorId: ctx.actor.userId,
      authorKind: ctx.actor.kind,
      content: sysText,
    })
  }

  const removedBotIds = result.removedBotUserIds ?? []
  const removedBotSet = new Set(removedBotIds)
  const removedBotNames = cascadedBots
    .filter((bot) => removedBotSet.has(bot.userId))
    .map((bot) => bot.name)
    .filter(Boolean)

  if (!isGroup && channel.serverId && channel.type === "text" && removedBotNames.length > 0 && recipients.length > 0) {
    const targetName = targetUser?.name || "A member"
    const botList = removedBotNames.join(", ")
    const reasonText = isSelf
      ? `${targetName} left this channel`
      : `${targetName} was removed from this channel`
    await postChannelSystemMessage(db, {
      channelId,
      serverId: channel.serverId,
      authorId: ctx.actor.userId,
      authorKind: ctx.actor.kind,
      content: `Removed ${botList} because ${reasonText}`,
    })
  }

  const allRemovedUserIds = [targetUserId, ...removedBotIds]
  const notifyUsers = [...new Set([...recipients, ...allRemovedUserIds])]
  const membershipEvents = allRemovedUserIds.map((removedId) => ({
    type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
    relation: "access",
    present: false,
    serverId: channel.serverId,
    channelId,
    userId: removedId,
  } as const))
  const updatedAt = new Date().toISOString()
  const removedFollows = result.removedFollows ?? []
  if (isRestrictedPublic && channel.serverId) {
    await Promise.all([
      ...membershipEvents.map((event) => fanOutToServerMembers(channel.serverId!, event)),
      ...removedFollows.map((follow) =>
        fanOutToServerMembers(channel.serverId!, {
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: follow.channelId,
          serverId: follow.serverId,
          botId: follow.botId,
          state: "unfollowed",
          updatedAt,
        }),
      ),
    ])
  } else {
    await Promise.all([
      ...membershipEvents.flatMap((event) => notifyUsers.map((uid) => broadcastToUserSafe(uid, event))),
      ...removedFollows.flatMap((follow) =>
        notifyUsers.map((uid) =>
          broadcastToUserSafe(uid, {
            type: WS_EVENTS.BOT_FOLLOW_UPDATE,
            channelId: follow.channelId,
            serverId: follow.serverId,
            botId: follow.botId,
            state: "unfollowed",
            updatedAt,
          })
        )
      ),
    ])
  }

  if (isGroup && newCreatorId && newCreatorId !== targetUserId && recipients.length > 0) {
    const updateEvent = {
      type: WS_EVENTS.CHANNEL_UPDATE,
      serverId: null,
      channelId,
      changes: { creatorId: newCreatorId },
    } as const
    await Promise.all(recipients.map((uid) => broadcastToUserSafe(uid, updateEvent)))
  }

  return new Response(null, { status: 204 })
})
