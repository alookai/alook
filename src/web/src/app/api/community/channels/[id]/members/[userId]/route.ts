import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeError } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { queries, WS_EVENTS, isGroupDm, isThread, DM_SERVER, parseRef } from "@alook/shared"
import { broadcastToUserSafe } from "@/lib/community/fanout"
import { requireChannelAccess } from "@/lib/community/permissions"
import { resolveTargetForMember } from "@/lib/community/resolve-ref"
import { postGroupDmSystemMessage } from "@/lib/community/group-dm"

const REF_PLACEHOLDER_ID = "resolve"

/**
 * Remove a member from a private access unit (channel).
 *   - Self-leave: any member may remove THEMSELVES (drop their own access).
 *   - Remove others: CREATOR only (add is open to members, but evicting someone
 *     else is the creator's call; admins have no content privilege here).
 *   - A creator may self-leave after deterministic creator handoff. Removing
 *     another current creator remains out of scope.
 */
export const DELETE = withAuth(communityActorPolicy({ allowInactiveBot: true }), async (req: NextRequest, ctx) => {
  const pathChannelId = ctx.params?.id
  const pathTargetUserId = ctx.params?.userId
  if (!pathChannelId || !pathTargetUserId) return writeError("missing params", 400)

  const db = getPrimaryDb(ctx.env.DB)
  let channelId = pathChannelId
  let targetUserId = pathTargetUserId

  if (ctx.actor.kind === "bot") {
    if (pathChannelId !== REF_PLACEHOLDER_ID || pathTargetUserId !== "self") {
      return writeError("bots may only leave themselves by channel ref", 403)
    }
    const ref = req.nextUrl.searchParams.get("ref")
    if (!ref) return writeError("channel ref required", 400)
    let parsed: ReturnType<typeof parseRef> | undefined
    try {
      parsed = parseRef(ref)
    } catch {
      parsed = undefined
    }
    if (parsed?.server === DM_SERVER) return writeError("DMs cannot be left", 400)
    const resolved = await resolveTargetForMember(db, ctx.actor.userId, ref, {
      createDmIfMissing: false,
      createThreadIfMissing: false,
      callerKind: "bot",
    })
    if ("error" in resolved) return writeError(resolved.message, resolved.error)
    if (resolved.kind === "dm") return writeError("DMs cannot be left", 400)
    channelId = resolved.channelId
    targetUserId = ctx.actor.userId
  }

  const access = await requireChannelAccess(db, channelId, ctx.actor.userId)
  if (!access.ok) return writeError(access.error, access.status)

  const channel = access.value.channel
  const isGroup = isGroupDm(channel.type)

  if (isThread(channel.type) || channel.parentMessageId) {
    return writeError("threads inherit their parent's members — remove participants instead", 400)
  }
  if (!isGroup && !access.value.isPrivate) {
    return writeError("public channels cannot be left independently — leave the server instead", 400)
  }
  const isSelf = targetUserId === ctx.actor.userId
  if (channel.creatorId === targetUserId && !isSelf) {
    return writeError(isGroup ? "can't remove the group owner" : "can't remove the channel creator", 400)
  }
  // Self-leave is always allowed; removing anyone else is creator-only.
  if (!isSelf && !access.value.isCreator) return writeError("forbidden", 403)

  const targetUser = isGroup ? (await queries.user.getUsersByIds(db, [targetUserId]))[0] : undefined
  const result = await queries.communityChannel.deleteChannelMemberAndChildParticipants(
    db,
    channelId,
    targetUserId,
    { requireSurvivingHuman: ctx.actor.kind === "human" && isSelf },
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

  // Notify the removed user (drop the channel) plus the remaining audience.
  const recipients = await queries.communityChannel.getPrivateChannelAudienceUserIds(db, channelId)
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

  const event = {
    type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
    relation: "access",
    present: false,
    serverId: channel.serverId,
    channelId,
    userId: targetUserId,
  } as const
  await Promise.all(
    [...new Set([...recipients, targetUserId])].map((uid) => broadcastToUserSafe(uid, event))
  )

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
