import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { getDb } from "@/lib/db"
import { parseCommunityServerMembersRead, MAX_MEMBERS_PAGE_SIZE } from "@alook/shared"
import { queries } from "@alook/shared/db"
import {
  annotateRestrictedPrivateChannelMembers,
  requireChannelAccess,
  requireServerMember,
} from "@/lib/community/server/permissions.server"
import { parseBoundedInt } from "@/lib/community/messages/messages"
import { mapMemberForApi } from "@/lib/community/social/member-payload"
import {
  encodeMemberSearchCursor,
  parseMemberSearchCursor,
} from "@/lib/community/social/member-search-cursor"

export const GET = withAuth(humanAuthPolicy, async (req, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getDb(ctx.env.DB)
  const auth = await requireServerMember(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const url = new URL(req.url)
  const q = url.searchParams.get("q")?.trim() ?? ""
  if (q.length < 1) return writeError("q required", 400)

  const limit = parseBoundedInt(
    url.searchParams.get("limit"),
    MAX_MEMBERS_PAGE_SIZE,
    MAX_MEMBERS_PAGE_SIZE,
  )
  const cursor = parseMemberSearchCursor(
    url.searchParams.get("cursor"),
    { serverId, query: q },
  )
  if (cursor === null) return writeError("invalid cursor", 400)

  const excludeChannelId = url.searchParams.get("excludeChannelId")?.trim() || null
  const rawExcludeRelation = url.searchParams.get("excludeRelation")
  if (rawExcludeRelation !== null && rawExcludeRelation !== "access" && rawExcludeRelation !== "notify") {
    return writeError("invalid excludeRelation", 400)
  }
  let excludeChannel: { channelId: string; relation: "access" | "notify"; excludeUserId?: string | null } | undefined
  let privateAccessChannel: { channelId: string; creatorId: string | null } | null = null
  if (excludeChannelId) {
    const channelAccess = await requireChannelAccess(db, excludeChannelId, ctx.userId)
    if (!channelAccess.ok) return writeError(channelAccess.error, channelAccess.status)
    if (channelAccess.value.channel.serverId !== serverId) {
      return writeError("channel does not belong to this server", 400)
    }
    const relation = rawExcludeRelation ?? "access"
    excludeChannel = relation === "notify"
      ? { channelId: channelAccess.value.channel.id, relation: "notify" }
      : { channelId: channelAccess.value.anchor.id, relation: "access", excludeUserId: channelAccess.value.anchor.creatorId }
    if (relation === "access" && channelAccess.value.isPrivate) {
      privateAccessChannel = {
        channelId: channelAccess.value.anchor.id,
        creatorId: channelAccess.value.anchor.creatorId,
      }
    }
  }

  const page = await queries.communityMember.searchMembers(db, serverId, q, {
    limit,
    cursor,
    ...(excludeChannel ? { excludeChannel } : {}),
  })
  // No bot gating here — `searchMembers` never selected the bot columns and this
  // route never emitted `isBot`/`ownerUserId`. Only addable private-channel
  // searches annotate `addRestrictedReason` (pass-as-human preserved).
  const members = await annotateRestrictedPrivateChannelMembers(db, {
    serverId,
    privateAccessChannel,
    members: page.members.map((r) => mapMemberForApi(r, ctx.userId)),
  })
  const nextCursor = page.cursor
    ? encodeMemberSearchCursor({
        serverId,
        query: q,
        name: page.cursor.name,
        id: page.cursor.id,
      })
    : undefined

  return writeJSON(parseCommunityServerMembersRead({ viewerId: ctx.userId, serverId, members, limit, hasMore: page.hasMore, cursor: nextCursor }, serverId, ctx.userId, true))
})
