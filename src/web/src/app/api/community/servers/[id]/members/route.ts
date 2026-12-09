import { withAuth } from "@/lib/middleware/auth-policy"
import { NextResponse, type NextRequest } from "next/server"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getDb, getPrimaryDb } from "@/lib/db"
import {
  queries, parseCommunityServerMembersRead,
  formatHandle,
  parseNameAndTag,
  DEFAULT_MEMBERS_PAGE_SIZE,
  MAX_MEMBERS_PAGE_SIZE,
} from "@alook/shared"
import { communityActorPolicy, rejectBot } from "@/lib/middleware/community-actor"
import { requireChannelAccess, requireServerMember } from "@/lib/community/server/permissions.server"
import { addOwnedBotToServer } from "@/lib/community/server/server-bot-join.server"
import { parseBoundedInt, parseMemberCursor, buildMemberPaginatedResponse } from "@/lib/community/messages/messages"
import { encodeMemberSearchCursor, parseMemberSearchCursor } from "@/lib/community/social/member-search-cursor"
import { mapMemberForApi } from "@/lib/community/social/member-payload"
import { fetchOnlineUserIds, toMemberStatus } from "@/lib/community/social/member-presence"

/**
 * Bot server resolution is member-scoped and returns404 for inaccessible
 * servers. Its lean roster uses a stable keyset cursor because server
 * membership is unbounded; human profile fields retain their owner gates.
 */
export const GET = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const db = getDb(ctx.env.DB)

  if (ctx.actor.kind === "bot") {
    return handleBotList(req, ctx.env, db, ctx.actor.userId)
  }
  return handleHumanList(req, db, ctx.actor.userId, ctx.params?.id)
})

export const POST = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const rejected = rejectBot(ctx.actor)
  if (rejected) return rejected

  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const [body, bodyErr] = await parseJsonBody<unknown>(req)
  if (bodyErr) return bodyErr
  if (!body || typeof body !== "object") {
    return writeError("invalid request body", 400)
  }

  const rawUserId = (body as { userId?: unknown }).userId
  const targetUserId = typeof rawUserId === "string" ? rawUserId.trim() : ""
  if (!targetUserId) return writeError("userId is required", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerMember(db, serverId, ctx.actor.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const result = await addOwnedBotToServer(db, {
    serverId,
    botId: targetUserId,
    ownerUserId: ctx.actor.userId,
  })
  if (!result.ok) return writeError(result.error, result.status)

  return writeJSON(
    {
      member: result.member,
      serverId: result.serverId,
      online: result.online,
      alreadyMember: result.alreadyMember,
    },
    result.alreadyMember ? 200 : 201,
  )
})

async function handleBotList(
  req: NextRequest,
  env: Env,
  db: ReturnType<typeof getDb>,
  botUserId: string,
): Promise<NextResponse> {
  const url = new URL(req.url)
  const serverRef = url.searchParams.get("server")
  if (!serverRef) {
    return NextResponse.json({ error: "missing server query param" }, { status: 400 })
  }
  if (!parseNameAndTag(serverRef)) {
    return NextResponse.json({ error: "invalid server handle, expected name#0042" }, { status: 400 })
  }

  const servers = await queries.communityServer.resolveServerByNameForMember(db, botUserId, serverRef)
  if (servers.length === 0) {
    return NextResponse.json({ error: `server not found: ${serverRef}` }, { status: 404 })
  }
  const serverId = servers[0]!.id

  // Forward-paginated roster (opaque `joinedAt|id` cursor) — same as the human
  // arm; the server roster is potentially unbounded so unlike a channel/thread
  // roster it must page.
  const limit = parseBoundedInt(
    url.searchParams.get("limit"),
    DEFAULT_MEMBERS_PAGE_SIZE,
    MAX_MEMBERS_PAGE_SIZE,
  )
  const cursor = parseMemberCursor(url.searchParams.get("cursor"))
  const page = await queries.communityMember.listMembersPaginated(db, serverId, { cursor, limit })

  // Bulk presence for THIS page's user ids only (bounded) — never per-member.
  const onlineSet = await fetchOnlineUserIds(env, page.members.map((r) => r.userId), serverId)

  const members = page.members.map((r) => ({
    handle: formatHandle(r.userName ?? "", r.discriminator ?? "0000"),
    role: r.role ?? "member",
    online: onlineSet.has(r.userId),
    status: toMemberStatus(r),
  }))

  const cursorOut = page.cursor ? `${page.cursor.joinedAt}|${page.cursor.id}` : undefined

  return NextResponse.json({ members, hasMore: page.hasMore, cursor: cursorOut })
}

async function handleHumanList(
  req: NextRequest,
  db: ReturnType<typeof getDb>,
  userId: string,
  serverId: string | undefined,
): Promise<NextResponse> {
  if (!serverId) return writeError("missing server id", 400)

  const auth = await requireServerMember(db, serverId, userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const url = new URL(req.url)
  const limit = parseBoundedInt(
    url.searchParams.get("limit"),
    DEFAULT_MEMBERS_PAGE_SIZE,
    MAX_MEMBERS_PAGE_SIZE,
  )
  const excludeChannelId = url.searchParams.get("excludeChannelId")?.trim() || null
  const rawExcludeRelation = url.searchParams.get("excludeRelation")
  if (rawExcludeRelation !== null && rawExcludeRelation !== "access" && rawExcludeRelation !== "notify") {
    return writeError("invalid excludeRelation", 400)
  }
  let excludeChannel: { channelId: string; relation: "access" | "notify"; excludeUserId?: string | null } | undefined
  let privateAccessChannel: { channelId: string; creatorId: string | null } | null = null
  if (excludeChannelId) {
    const channelAccess = await requireChannelAccess(db, excludeChannelId, userId)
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

  const annotateRestricted = async <T extends { userId: string }>(rows: T[]): Promise<Array<T & { addRestrictedReason?: "owner_not_in_channel" }>> => {
    if (!privateAccessChannel || rows.length === 0) return rows
    const restricted = await queries.communityMember.findRestrictedBotsForPrivateChannelAdd(db, {
      serverId,
      channelId: privateAccessChannel.channelId,
      channelCreatorId: privateAccessChannel.creatorId,
      candidateUserIds: rows.map((row) => row.userId),
    })
    if (restricted.size === 0) return rows
    return rows.map((row) =>
      restricted.has(row.userId)
        ? { ...row, addRestrictedReason: "owner_not_in_channel" as const }
        : row,
    )
  }

  const q = url.searchParams.get("q")?.trim() ?? ""
  if (q.length > 0) {
    const searchCursor = parseMemberSearchCursor(url.searchParams.get("cursor"), { serverId, query: q })
    if (searchCursor === null) return writeError("invalid cursor", 400)
    const page = await queries.communityMember.searchMembers(db, serverId, q, {
      limit,
      cursor: searchCursor,
      ...(excludeChannel ? { excludeChannel } : {}),
    })
    const members = await annotateRestricted(page.members.map((r) => mapMemberForApi(r, userId)))
    const nextCursor = page.cursor
      ? encodeMemberSearchCursor({ serverId, query: q, name: page.cursor.name, id: page.cursor.id })
      : undefined
    return writeJSON(parseCommunityServerMembersRead({ viewerId: userId, serverId, members, limit, hasMore: page.hasMore, cursor: nextCursor }, serverId, userId, true))
  }

  const cursor = parseMemberCursor(url.searchParams.get("cursor"))

  // Fetch page + total in parallel — total is returned in the envelope so the
  // settings tab (SettingsMembers) can show the real member count without a
  // second round-trip to /members/count.
  const [page, total] = await Promise.all([
    queries.communityMember.listMembersPaginated(db, serverId, {
      cursor,
      limit,
      ...(excludeChannel ? { excludeChannel } : {}),
    }),
    queries.communityMember.countMembers(db, serverId),
  ])

  // Build the cursor string from the raw page rows (which carry joinedAt)
  // BEFORE stripping down to the display shape — the Member type on the
  // client has no joinedAt field and shouldn't gain one.
  const envelope = buildMemberPaginatedResponse(page.members, page.hasMore)

  // Owner-scoped isBot/ownerUserId projection (via the shared mapper's
  // `botGating` opt): the caller sees `isBot`/`ownerUserId` ONLY on rows they
  // own; other bots appear as normal humans. This is the load-bearing
  // pass-as-human projection at the member-list layer.
  const members = await annotateRestricted(
    envelope.members.map((r) => mapMemberForApi(r, userId, { botGating: true })),
  )

  return writeJSON(parseCommunityServerMembersRead({ viewerId: userId, serverId, members, hasMore: envelope.hasMore, cursor: envelope.cursor, limit, total }, serverId, userId, false))
}
