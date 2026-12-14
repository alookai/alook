import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeError } from "@/lib/middleware/helpers"
import { resolveChannelLeaveTarget } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { WS_EVENTS, isThread } from "@alook/shared"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"

/**
 * Leave a thread (remove a participant row). The viewer may remove
 * THEMSELVES; the unit creator may remove anyone. Thread only. A later
 * mention/speak re-adds a user who left.
 *
 * (Muting is NOT here — that's the outer channel-header notification level,
 * per-layer, same control a channel uses. Participation is add/leave only.)
 */
export const DELETE = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const [target, targetErr] = await resolveChannelLeaveTarget(db, req, ctx.actor, ctx.params?.id, ctx.params?.userId)
  if (targetErr) return targetErr
  const { channelId, targetUserId } = target

  const access = await requireChannelAccess(db, channelId, ctx.actor.userId)
  if (!access.ok) return writeError(access.error, access.status)
  const type = access.value.channel.type
  if (!isThread(type)) {
    return writeError("not a thread", 400)
  }

  // Removing another participant is the UNIT creator's call — the person who
  // started the thread (`channel.creatorId`), NOT `access.value.isCreator`,
  // which resolves to the parent channel/forum's creator (the access anchor).
  // Any participant may always remove themselves.
  const isSelf = targetUserId === ctx.actor.userId
  const isUnitCreator = access.value.channel.creatorId === ctx.actor.userId
  if (!isSelf && !isUnitCreator) return writeError("forbidden", 403)

  const removed = await queries.communityChannel.deleteThreadParticipantWithCreatorHandoff(
    db,
    channelId,
    targetUserId,
  )
  if (!removed) return writeError("participant not found", 404)
  const event = {
    type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
    relation: "notify",
    present: false,
    serverId: access.value.channel.serverId,
    channelId,
    userId: targetUserId,
  } as const
  const remaining = await queries.communityMembersResolver.resolveChannelContentRecipientUserIds(db, channelId)
  for (const userId of new Set([...remaining, targetUserId])) {
    void broadcastToUserSafe(userId, event)
  }
  return new Response(null, { status: 204 })
})
