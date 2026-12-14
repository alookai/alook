import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { WS_EVENTS, isThread, PARTICIPANT_SOURCE } from "@alook/shared"
import { fanOutToUsers } from "@/lib/community/server/fanout.server"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"

// GET (the participant-list READ) was retired: the unified `/members` endpoint
// now serves the notify set in the canonical `MappedMember` shape, and the
// thread panel reads that. Only the participant WRITE endpoints remain here
// (POST add + DELETE in `[userId]/route.ts`).

/**
 * Add a participant to a thread — the "add from channel" flow. ANY current
 * viewer with access may add (passing `requireChannelAccess` means the
 * caller can see the unit — i.e. is a member of the parent channel/forum).
 * Other joins happen automatically via mention/speak. The target must be a
 * member of the PARENT's access audience (you can only pull in people who can
 * already see the channel/forum the unit lives in).
 */
export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const access = await requireChannelAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)
  const channel = access.value.channel
  if (!isThread(channel.type)) {
    return writeError("not a thread", 400)
  }

  const [body, bodyErr] = await parseJsonBody<{ userId?: string }>(req)
  if (bodyErr) return bodyErr
  const targetUserId = body.userId
  if (!targetUserId || typeof targetUserId !== "string") {
    return writeError("userId is required", 400)
  }

  // The target must be able to see the parent channel. Verify single-user
  // membership/readability via the same SQL access predicate used by channel
  // reads instead of materializing the full parent roster.
  const parentId = channel.parentChannelId
  if (!parentId) return writeError("thread has no parent channel", 400)
  const readableParent = await queries.communityChannel.getChannelForMember(db, parentId, targetUserId)
  if (!readableParent) {
    return writeError("user is not a member of the parent channel", 400)
  }

  const created = await queries.communityThread.addThreadParticipant(db, {
    threadChannelId: channelId,
    userId: targetUserId,
    source: PARTICIPANT_SOURCE.ADDED,
  })

  if (created) {
    const event = {
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
    relation: "notify",
    present: true,
      serverId: channel.serverId,
      channelId,
      userId: targetUserId,
    } as const
    const recipients = await queries.communityMembersResolver.resolveChannelContentRecipientUserIds(db, channelId)
    void fanOutToUsers([...new Set(recipients)], event)
  }

  return writeJSON({ ok: true }, 201)
})
