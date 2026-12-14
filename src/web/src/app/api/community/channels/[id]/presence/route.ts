import { withAuth } from "@/lib/middleware/auth-policy"
import { queries, readOrStale } from "@alook/shared/db"
import { PRESENCE_MEMBER_CAP } from "@alook/shared"
import { getDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"
import { fetchUserPresence } from "@/lib/community/social/member-presence"

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getDb(ctx.env.DB)
  const auth = await requireChannelAccess(db, channelId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  if (auth.value.channel.type === "dm") {
    const peer = await queries.communityDm.getDMPeer(db, channelId, ctx.userId)
    if (!peer) return writeError("forbidden", 403)
    const blocked = await queries.communityFriendship.isBlocked(db, ctx.userId, peer.otherUserId)
    if (blocked) return writeError("blocked", 403)
  }

  const { value, stale } = await readOrStale<{ userIds: string[]; truncated: boolean }>(
    async () => {
      const allUserIds = [
        ...new Set(
          await queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
            db,
            channelId,
            undefined,
            auth.value.channel,
          ),
        ),
      ]
      return {
        userIds: allUserIds.slice(0, PRESENCE_MEMBER_CAP),
        truncated: allUserIds.length > PRESENCE_MEMBER_CAP,
      }
    },
    { userIds: [], truncated: false },
    { route: "community/channels/presence" },
  )

  const presence = stale ? undefined : await fetchUserPresence(ctx.env, value.userIds, channelId)
  return writeJSON({
    ...(presence ?? { online: [], offline: [] }),
    truncated: value.truncated,
    limit: PRESENCE_MEMBER_CAP,
    ...(!presence ? { stale: true } : {}),
  })
})
