import { FORUM_ARCHIVE_TAG, queries, type Database } from "@alook/shared"
import { encodeForumCreatedAtCursor, type ForumFeedCursor } from "../channels/forum-feed-cursor"

export async function readCommunityForumRows(
  db: Database,
  channelId: string,
  input: {
    userId?: string
    tag?: string
    cursor?: Pick<ForumFeedCursor, "createdAt" | "id">
    pageSize: number
    includes: ReadonlySet<string>
  },
) {
  const pinnedRows = input.userId && input.tag !== FORUM_ARCHIVE_TAG
    ? await queries.communityThreadPin.listPinnedThreadsInParent(db, input.userId, channelId, { tag: input.tag ?? null })
    : []
  const pinnedIds = new Set(pinnedRows.map((row) => row.id))
  const rows = await queries.communityThread.listForumThreadsByCreatedAt(db, {
    parentChannelId: channelId,
    ...(input.tag ? { tag: input.tag } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
    limit: input.pageSize + pinnedIds.size + 1,
  })
  const ordinaryAll = pinnedIds.size > 0
    ? rows.filter((row) => !pinnedIds.has(row.id))
    : rows
  const hasMore = ordinaryAll.length > input.pageSize
  const ordinaryThreads = hasMore ? ordinaryAll.slice(0, input.pageSize) : ordinaryAll
  const last = ordinaryThreads.at(-1)
  const nextCursor = hasMore && last
    ? encodeForumCreatedAtCursor({ parentChannelId: channelId, createdAt: last.createdAt, id: last.id, tag: input.tag ?? null })
    : undefined
  const threads = input.cursor ? ordinaryThreads : [...pinnedRows, ...ordinaryThreads]
  const parentMessageIds = threads.flatMap(thread => thread.parentMessageId ? [thread.parentMessageId] : [])
  const threadIds = threads.map(thread => thread.id)
  const [parentMessages, firstMessages, tags, participants] = await Promise.all([
    input.includes.has("parentMessage") ? queries.communityMessage.getMessagesByIdsInScope(db, parentMessageIds, { channelId }) : Promise.resolve([]),
    input.includes.has("firstMessage") ? queries.communityMessage.getFirstMessageResourcesByChannelIds(db, threadIds) : Promise.resolve([]),
    input.includes.has("tags") ? queries.communityMessageTag.listTagsForMessages(db, parentMessageIds) : Promise.resolve([]),
    input.includes.has("participants") ? queries.communityThread.listParticipantsForChannels(db, threadIds, 5) : Promise.resolve([]),
  ])
  return { threads, parentMessages, firstMessages, tags, participants, hasMore, nextCursor }
}
