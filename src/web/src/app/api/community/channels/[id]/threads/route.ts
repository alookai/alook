import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError } from "@/lib/middleware/helpers"
import { getDb } from "@/lib/db"
import { FORUM_ARCHIVE_TAG, isForum, MAX_FORUM_TAG_LENGTH, COMMUNITY_RESOURCE_CONTRACT_VERSION } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { requireMessageSurfaceAccess } from "@/lib/community/server/permissions.server"
import { writeCommunityThreadsRead } from "@/lib/community/server/thread-read.server"
import { parseBoundedInt } from "@/lib/community/messages/messages"
import { parseForumCreatedAtCursor } from "@/lib/community/channels/forum-feed-cursor"
import { readCommunityForumRows } from "@/lib/community/server/forum-feed.server"

function parseChildActivityCursor(raw: string | null): { activityAt: string; id: string } | undefined | null {
  if (!raw) return undefined
  const separator = raw.indexOf("|")
  if (separator <= 0 || separator === raw.length - 1 || raw.indexOf("|", separator + 1) !== -1) {
    return null
  }
  return {
    activityAt: raw.slice(0, separator),
    id: raw.slice(separator + 1),
  }
}

export const GET = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getDb(ctx.env.DB)

  const contract = COMMUNITY_RESOURCE_CONTRACT_VERSION
  const access = await requireMessageSurfaceAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)
  const channel = access.value.surface === "channel" ? access.value.channel
    : await queries.communityChannel.getChannelForMember(db, channelId, ctx.userId)
  if (!channel) return writeError("not found", 404)
  if (channel.type === "dm") return writeCommunityThreadsRead(db, ctx.userId, channel, [], undefined, undefined, contract)

  const archivedParam = req.nextUrl.searchParams.get("archived")
  const archived = archivedParam === "true" ? true : archivedParam === "false" ? false : undefined

  const rawTag = req.nextUrl.searchParams.get("tag")
  const tag = rawTag?.trim().toLowerCase()
  if (rawTag !== null && !tag) return writeError("tag is required", 400)
  if (tag && tag.length > MAX_FORUM_TAG_LENGTH) return writeError(`tag must be ≤ ${MAX_FORUM_TAG_LENGTH} characters`, 400)

  const order = req.nextUrl.searchParams.get("order")
  if (order !== null && order !== "createdAt") return writeError("invalid order", 400)

  const includes = new Set(
    (req.nextUrl.searchParams.get("include") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  )
  const allowedIncludes = new Set(["parentMessage", "firstMessage", "tags", "participants"])
  if ([...includes].some((value) => !allowedIncludes.has(value))) {
    return writeError("invalid include", 400)
  }

  let threads: Array<(Awaited<ReturnType<typeof queries.communityChannel.listChildChannels>>[number] | Awaited<ReturnType<typeof queries.communityThread.listForumThreadsByCreatedAt>>[number]) & { pinnedAt?: string | null }>
  let hasMore = false
  let nextCursor: string | undefined
  if (order === "createdAt") {
    if (!isForum(channel.type)) return writeError("not a forum", 400)
    if (archived === true) return writeError("createdAt order only supports active threads", 400)
    const pageSize = parseBoundedInt(req.nextUrl.searchParams.get("limit"), 50, 100)
    const cursor = parseForumCreatedAtCursor(req.nextUrl.searchParams.get("cursor"), {
      parentChannelId: channelId,
      tag: tag ?? null,
    })
    if (cursor === null) return writeError("invalid cursor", 400)

    const page = await readCommunityForumRows(db, channelId, { userId: ctx.userId, tag, cursor: cursor ?? undefined, pageSize, includes })
    return writeCommunityThreadsRead(db, ctx.userId, channel, page.threads, { messages: [...page.parentMessages, ...page.firstMessages], tags: page.tags, participants: page.participants }, { hasMore: page.hasMore, nextCursor: page.nextCursor ?? null }, contract)

  } else {
    const pageSize = parseBoundedInt(req.nextUrl.searchParams.get("limit"), 100, 200)
    const cursor = parseChildActivityCursor(req.nextUrl.searchParams.get("cursor"))
    if (cursor === null) return writeError("invalid cursor", 400)

    const shouldReadPins = Boolean(channel.serverId && archived !== true && tag !== FORUM_ARCHIVE_TAG)
    const maxDefaultPinned = shouldReadPins ? (queries.communityThreadPin.THREAD_PIN_MAX_PER_PARENT ?? 5) : 0
    const initialLimit = pageSize + maxDefaultPinned + 1
    const [pinnedRows, initialRawThreads] = await Promise.all([
      shouldReadPins
        ? queries.communityThreadPin.listPinnedThreadsInParent(db, ctx.userId, channelId, { tag: tag ?? null })
        : Promise.resolve([]),
      queries.communityChannel.listChildChannels(db, channelId, {
        archived,
        type: "thread",
        limit: initialLimit,
        ...(cursor ? { cursor } : {}),
      }),
    ])
    const pinnedIds = new Set(pinnedRows.map((row) => row.id))
    let rawThreads = initialRawThreads
    if (
      pinnedIds.size > maxDefaultPinned
      && rawThreads.length === initialLimit
      && rawThreads.filter((row) => !pinnedIds.has(row.id)).length <= pageSize
    ) {
      rawThreads = await queries.communityChannel.listChildChannels(db, channelId, {
        archived,
        type: "thread",
        limit: pageSize + pinnedIds.size + 1,
        ...(cursor ? { cursor } : {}),
      })
    }
    const ordinaryAll = pinnedIds.size > 0
      ? rawThreads.filter((row) => !pinnedIds.has(row.id))
      : rawThreads
    hasMore = ordinaryAll.length > pageSize
    const ordinaryThreads = hasMore ? ordinaryAll.slice(0, pageSize) : ordinaryAll
    const last = ordinaryThreads[ordinaryThreads.length - 1]
    if (hasMore && last) {
      nextCursor = `${last.lastMessageAt ?? last.createdAt}|${last.id}`
    }
    threads = cursor ? ordinaryThreads : [...pinnedRows, ...ordinaryThreads]

    const forum = isForum(channel.type)
    const openerIds = threads.map((child) => child.parentMessageId).filter((id): id is string => !!id)
    const needArchiveFilter = forum && openerIds.length > 0
    const needTagFilter = rawTag !== null && tag !== FORUM_ARCHIVE_TAG && openerIds.length > 0
    const [archivedOpenerList, matchingTagList] = await Promise.all([
      needArchiveFilter
        ? queries.communityMessageTag.filterMessageIdsByTag(db, openerIds, FORUM_ARCHIVE_TAG)
        : Promise.resolve([]),
      needTagFilter
        ? queries.communityMessageTag.filterMessageIdsByTag(db, openerIds, tag!)
        : Promise.resolve([]),
    ])
    const archivedOpeners = new Set(archivedOpenerList)

    if (rawTag !== null) {
      const matching = tag === FORUM_ARCHIVE_TAG
        ? archivedOpeners
        : new Set(matchingTagList)
      threads = threads.filter((child) => (
        !!child.parentMessageId
        && matching.has(child.parentMessageId)
        && (tag === FORUM_ARCHIVE_TAG || !archivedOpeners.has(child.parentMessageId))
      ))
    } else if (forum) {
      threads = threads.filter((child) => (
        !child.parentMessageId || !archivedOpeners.has(child.parentMessageId)
      ))
    }
  }

  const parentMessageIds = threads
    .map((thread) => thread.parentMessageId)
    .filter((id): id is string => !!id)
  const threadIds = threads.map((thread) => thread.id)
  const [parentMessages, firstMessages, tags, participants] = await Promise.all([
    includes.has("parentMessage")
    ? queries.communityMessage.getMessagesByIdsInScope(db, parentMessageIds, { channelId })
    : Promise.resolve([]),
    includes.has("firstMessage")
    ? queries.communityMessage.getFirstMessageResourcesByChannelIds(db, threadIds)
    : Promise.resolve([]),
    includes.has("tags")
    ? queries.communityMessageTag.listTagsForMessages(db, parentMessageIds)
    : Promise.resolve([]),
    includes.has("participants")
    ? queries.communityThread.listParticipantsForChannels(db, threadIds, 5)
    : Promise.resolve([]),
  ])

  return writeCommunityThreadsRead(db, ctx.userId, channel, threads, { messages: [...parentMessages, ...firstMessages], tags, participants }, { hasMore, nextCursor: nextCursor ?? null }, contract)
})
