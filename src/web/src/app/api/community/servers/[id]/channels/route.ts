import { withAuth } from "@/lib/middleware/auth-policy"
import { communityChannelResourceFromStorage } from "@alook/shared"
import { FORUM_SIDEBAR_MAX_PER_PARENT, FORUM_SIDEBAR_ACTIVE_WITHIN, FORUM_SIDEBAR_ACTIVITY_WINDOW_MS, BUSINESS_SCHEMA_VERSION, CommunityForumSidebarChannelSummarySchema, CommunityForumSidebarEnvelopeSchema } from "@alook/shared"
import { readCommunityResourceBundle } from "@/lib/community/server/attention-resources.server"
import { NextResponse, NextRequest } from "next/server"
import { supportsSidebarThreads } from "@/lib/community/channels/forum-sidebar"
import { getDb } from "@/lib/db"
import { compareAsciiSqliteBinary, GROUP_SERVER, parseNameAndTag } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { buildGroupDmChannelGroups, buildServerChannelGroups } from "@/lib/community/server/list-channels.server"
import { requireServerMember } from "@/lib/community/server/permissions.server"
import { readCommunityServerChannelRows } from "@/lib/community/server/server-directory.server"

/**
 * Member-scoped bot resolution masks inaccessible servers as404. Channel
 * projection must also exclude private categories the bot cannot access.
 */
export const GET = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const db = getDb(ctx.env.DB)

  if (ctx.actor.kind === "human") {
    const serverId = ctx.params?.id
    if (!serverId) return NextResponse.json({ error: "missing server id" }, { status: 400 })
    const auth = await requireServerMember(db, serverId, ctx.actor.userId)
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
    const visibleChannels = await readCommunityServerChannelRows(db, serverId, ctx.actor.userId)
    const search = req.nextUrl.searchParams
    const sidebarKeys = ["type", "parentType", "participating", "activeWithin", "limitPerParent", "retainId", "include"]
    const wantsSidebarThreads = sidebarKeys.some((key) => search.has(key))
    if (!wantsSidebarThreads) return NextResponse.json({ channels: visibleChannels.map(communityChannelResourceFromStorage) })

    if (
      search.get("type") !== "thread" ||
      !["forum", "forum,text"].includes(search.get("parentType") ?? "") ||
      search.get("participating") !== "true" ||
      search.get("activeWithin") !== FORUM_SIDEBAR_ACTIVE_WITHIN ||
      search.get("include") !== "parentMessage"
    ) {
      return NextResponse.json({ error: "invalid thread sidebar query" }, { status: 400 })
    }
    const rawLimit = search.get("limitPerParent")
    const limitPerParent = rawLimit && /^\d+$/.test(rawLimit) ? Number(rawLimit) : NaN
    if (!Number.isInteger(limitPerParent) || limitPerParent < 1 || limitPerParent > FORUM_SIDEBAR_MAX_PER_PARENT) {
      return NextResponse.json({ error: `limitPerParent must be between 1 and ${FORUM_SIDEBAR_MAX_PER_PARENT}` }, { status: 400 })
    }
    const retainId = search.get("retainId")?.trim()
    if (search.has("retainId") && !retainId) {
      return NextResponse.json({ error: "retainId is required" }, { status: 400 })
    }

    const parentIds = visibleChannels.filter((channel) =>
      supportsSidebarThreads(channel.type) && (search.get("parentType") !== "forum" || channel.type === "forum")
    ).map((channel) => channel.id)
    const serverNow = new Date().toISOString()
    const windowMs = FORUM_SIDEBAR_ACTIVITY_WINDOW_MS
    const activeAfter = new Date(Date.parse(serverNow) - windowMs).toISOString()
    const maxDefaultPinned = queries.communityThreadPin.THREAD_PIN_MAX_PER_PARENT ?? 5
    const [pinnedRows, initialProjection] = await Promise.all([
      queries.communityThreadPin.listPinnedSidebarThreadsInServer(
        db,
        ctx.actor.userId,
        serverId,
        parentIds,
      ),
      queries.communityThread.listParticipatingForumThreads(db, {
        parentChannelIds: parentIds,
        userId: ctx.actor.userId,
        activeAfter,
        limitPerParent: limitPerParent + maxDefaultPinned,
        ...(retainId ? { retainId } : {}),
      }),
    ])
    const pinnedById = new Map(pinnedRows.map((row) => [row.id, row.pinnedAt] as const))
    const maxPinnedPerParent = pinnedRows.reduce((max, row) => {
      const count = pinnedRows.filter((other) => other.parentChannelId === row.parentChannelId).length
      return Math.max(max, count)
    }, 0)
    const projection = maxPinnedPerParent > maxDefaultPinned
      ? await queries.communityThread.listParticipatingForumThreads(db, {
          parentChannelIds: parentIds,
          userId: ctx.actor.userId,
          activeAfter,
          limitPerParent: limitPerParent + maxPinnedPerParent,
          ...(retainId ? { retainId } : {}),
        })
      : initialProjection
    const activeByParent = new Map<string, typeof projection.canonical>()
    for (const row of projection.canonical) {
      if (pinnedById.has(row.id) || !row.parentChannelId) continue
      const siblings = activeByParent.get(row.parentChannelId) ?? []
      if (siblings.length < limitPerParent) {
        siblings.push(row)
        activeByParent.set(row.parentChannelId, siblings)
      }
    }
    const activeCanonical = [...activeByParent.values()].flat()
    const combinedCanonical = [
      ...pinnedRows.map((row) => ({ ...row, pinnedAt: row.pinnedAt as string | null })),
      ...activeCanonical.map((row) => ({ ...row, pinnedAt: null as string | null })),
    ]
    const retainedRow = projection.retained
      ? { ...projection.retained, pinnedAt: pinnedById.get(projection.retained.id) ?? null }
      : null
    const rows = [...new Map(
      (retainedRow
        ? [...combinedCanonical, retainedRow]
        : combinedCanonical)
        .map((channel) => [channel.id, channel] as const),
    ).values()]
    const parentMessageIds = rows
      .map((channel) => channel.parentMessageId)
      .filter((id): id is string => !!id)
    const [rawResources, unreadRows] = await Promise.all([
      readCommunityResourceBundle(db, ctx.actor.userId, {
        channelIds: [...parentIds, ...rows.map(row => row.id)],
        messageIds: parentMessageIds,
        serverIds: [serverId],
        prefetchedChannels: visibleChannels,
      }),
      queries.communityInbox.listEligibleUnreadChannels(db, ctx.actor.userId, rows.map((channel) => channel.id), { includePassive: true }),
    ])
    const resources = {
      ...rawResources,
      channels: rawResources.channels.map((channel) => {
        const pinnedAt = pinnedById.get(channel.id)
        return channel.type === "thread" && pinnedAt
          ? { ...channel, pinnedAt }
          : channel
      }),
    }
    const unreadIds = new Set(unreadRows.map((row) => row.channelId))
    const projectChannel = (channel: (typeof rows)[number]) => CommunityForumSidebarChannelSummarySchema.strip().parse({
      ...channel,
      ...(channel.pinnedAt ? { pinnedAt: channel.pinnedAt } : { pinnedAt: undefined }),
      expiresAt: new Date(Date.parse(channel.activityAt) + windowMs).toISOString(),
      unread: unreadIds.has(channel.id),
    })
    const sortSidebarSummaries = (
      a: ReturnType<typeof projectChannel>,
      b: ReturnType<typeof projectChannel>,
    ) => {
      const parentOrder = compareAsciiSqliteBinary(a.parentChannelId ?? "", b.parentChannelId ?? "")
      if (parentOrder !== 0) return parentOrder
      const leftPinned = a.pinnedAt ?? null
      const rightPinned = b.pinnedAt ?? null
      if (leftPinned !== null && rightPinned !== null) {
        return compareAsciiSqliteBinary(rightPinned, leftPinned) || compareAsciiSqliteBinary(b.id, a.id)
      }
      if (leftPinned !== null) return -1
      if (rightPinned !== null) return 1
      return compareAsciiSqliteBinary(b.activityAt, a.activityAt) || compareAsciiSqliteBinary(b.id, a.id)
    }
    const canonicalChannels = combinedCanonical.map(projectChannel).sort(sortSidebarSummaries)
    const retainedChannel = retainedRow ? projectChannel(retainedRow) : null
    let channels = canonicalChannels
    if (
      retainedChannel?.parentChannelId &&
      !canonicalChannels.some((channel) => channel.id === retainedChannel.id)
    ) {
      const parentId = retainedChannel.parentChannelId
      const parentPinned = canonicalChannels.filter((channel) => channel.parentChannelId === parentId && Boolean(channel.pinnedAt))
      const parentActive = canonicalChannels.filter((channel) => channel.parentChannelId === parentId && !channel.pinnedAt)
      channels = [
        ...canonicalChannels.filter((channel) => channel.parentChannelId !== parentId),
        ...parentPinned,
        ...parentActive.slice(0, limitPerParent - 1),
        retainedChannel,
      ].sort(sortSidebarSummaries)
    }
    return NextResponse.json(CommunityForumSidebarEnvelopeSchema.parse({
      schemaVersion: BUSINESS_SCHEMA_VERSION, serverId, resources,
      channels,
      canonicalChannels,
      retainedChannel,
      retainedDisposition: projection.retainedDisposition,
      serverNow,
    }))
  }

  const botUserId = ctx.actor.userId

  const serverRef = new URL(req.url).searchParams.get("server")
  if (!serverRef) {
    return NextResponse.json({ error: "missing server query param" }, { status: 400 })
  }
  if (serverRef === GROUP_SERVER) {
    const groups = await buildGroupDmChannelGroups(db, botUserId)
    return NextResponse.json({ groups })
  }
  if (!parseNameAndTag(serverRef)) {
    return NextResponse.json({ error: "invalid server handle, expected name#0042" }, { status: 400 })
  }

  const servers = await queries.communityServer.resolveServerByNameForMember(db, botUserId, serverRef)
  if (servers.length === 0) {
    return NextResponse.json({ error: `server not found: ${serverRef}` }, { status: 404 })
  }
  const groups = await buildServerChannelGroups(db, servers[0]!, botUserId)
  return NextResponse.json({ groups })
})
