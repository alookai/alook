import {
  canonicalCommunityUserImage,
  COMMUNITY_CONTRACT_VERSION,
  communityChannelResourceFromStorage,
  communityReadSchemas,
  CommunityResourceProfileSchema,
  FORUM_ARCHIVE_TAG,
  scopeForChannel,
  type CommunityContract,
  type CommunityMemberRelation,
  type CommunityResourceProfile,
  type CommunityThreadsRead,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { ApiMediaEdgeContext } from "./member-dto"
import {
  loadApiMessageContext,
  mapMessageForApi,
  readCommunityResourceProfiles,
} from "./message-payload"
import { encodeForumCreatedAtCursor, type ApiForumFeedCursor } from "./message-window"

function resourceProfile(
  fields: Pick<
    CommunityResourceProfile,
    "id" | "name" | "discriminator" | "avatar" | "avatarVersion"
  > &
    Partial<CommunityResourceProfile>,
): CommunityResourceProfile {
  return { ...fields }
}

type ParticipantInput<Profile> = Pick<
  CommunityMemberRelation,
  "channelId" | "userId" | "isCreator"
> & {
  profile: Profile
  participantCount?: number
}

function threadParticipantResources<Profile extends Pick<CommunityResourceProfile, "id">>(
  rows: readonly ParticipantInput<Profile>[],
): Pick<CommunityThreadsRead["included"], "members" | "participantCounts"> & {
  profiles: Profile[]
} {
  const profiles = new Map<string, Profile>()
  const counts = new Map<string, number>()
  const authoritativeCounts = new Map<string, number>()
  const members = rows.map((row): CommunityMemberRelation => {
    profiles.set(row.userId, row.profile)
    counts.set(row.channelId, (counts.get(row.channelId) ?? 0) + 1)
    if (row.participantCount !== undefined) {
      authoritativeCounts.set(row.channelId, row.participantCount)
    } else {
      authoritativeCounts.delete(row.channelId)
    }
    return {
      channelId: row.channelId,
      userId: row.userId,
      isCreator: row.isCreator,
      relation: "notify",
      source: "explicit",
      role: null,
      memberId: null,
    }
  })
  return {
    members,
    profiles: [...profiles.values()],
    participantCounts: [...counts].map(([channelId, count]) => ({
      channelId,
      count: authoritativeCounts.get(channelId) ?? count,
    })),
  }
}

export async function readCommunityForumRows(
  db: Database,
  channelId: string,
  input: {
    userId?: string
    tag?: string
    cursor?: Pick<ApiForumFeedCursor, "createdAt" | "id">
    pageSize: number
    includes: ReadonlySet<string>
    prefetchedCore?: {
      pinnedRows: Awaited<ReturnType<typeof queries.communityThreadPin.listPinnedThreadsInParent>>
      initialRows: Awaited<ReturnType<typeof queries.communityThread.listForumThreadsByCreatedAt>>
    }
  },
) {
  const canForumBatch =
    typeof (db as unknown as { select?: unknown })?.select === "function"
    && typeof queries.communityBatchForumReads?.batchReadForumEntryCore === "function"
    && typeof queries.communityBatchForumReads?.batchReadForumThreadIncludes === "function"
  const shouldReadPins = Boolean(input.userId && input.tag !== FORUM_ARCHIVE_TAG)
  const maxDefaultPinned = shouldReadPins
    ? (queries.communityThreadPin.THREAD_PIN_MAX_PER_PARENT ?? 5)
    : 0
  const initialLimit = input.pageSize + maxDefaultPinned + 1
  let pinnedRows: Awaited<ReturnType<typeof queries.communityThreadPin.listPinnedThreadsInParent>>
  let initialRows: Awaited<ReturnType<typeof queries.communityThread.listForumThreadsByCreatedAt>>
  if (input.prefetchedCore) {
    pinnedRows = input.prefetchedCore.pinnedRows
    initialRows = input.prefetchedCore.initialRows
  } else if (canForumBatch) {
    const core = await queries.communityBatchForumReads.batchReadForumEntryCore(db, {
      viewerId: input.userId,
      parentChannelId: channelId,
      ...(input.tag ? { tag: input.tag } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: initialLimit,
      includeReadState: false,
    })
    pinnedRows = core.pinnedRows
    initialRows = core.initialRows
  } else {
    ;[pinnedRows, initialRows] = await Promise.all([
      shouldReadPins
        ? queries.communityThreadPin.listPinnedThreadsInParent(db, input.userId!, channelId, {
            tag: input.tag ?? null,
          })
        : Promise.resolve([]),
      queries.communityThread.listForumThreadsByCreatedAt(db, {
        parentChannelId: channelId,
        ...(input.tag ? { tag: input.tag } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        limit: initialLimit,
      }),
    ])
  }
  const pinnedIds = new Set(pinnedRows.map((row) => row.id))
  let rows = initialRows
  if (
    pinnedIds.size > maxDefaultPinned
    && rows.length === initialLimit
    && rows.filter((row) => !pinnedIds.has(row.id)).length <= input.pageSize
  ) {
    rows = await queries.communityThread.listForumThreadsByCreatedAt(db, {
      parentChannelId: channelId,
      ...(input.tag ? { tag: input.tag } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: input.pageSize + pinnedIds.size + 1,
    })
  }
  const ordinaryAll = pinnedIds.size > 0 ? rows.filter((row) => !pinnedIds.has(row.id)) : rows
  const hasMore = ordinaryAll.length > input.pageSize
  const ordinaryThreads = hasMore ? ordinaryAll.slice(0, input.pageSize) : ordinaryAll
  const last = ordinaryThreads.at(-1)
  const nextCursor =
    hasMore && last
      ? encodeForumCreatedAtCursor({
          parentChannelId: channelId,
          createdAt: last.createdAt,
          id: last.id,
          tag: input.tag ?? null,
        })
      : undefined
  const threads = input.cursor ? ordinaryThreads : [...pinnedRows, ...ordinaryThreads]
  const parentMessageIds = threads.flatMap((thread) =>
    thread.parentMessageId ? [thread.parentMessageId] : [],
  )
  const threadIds = threads.map((thread) => thread.id)
  if (canForumBatch) {
    const included = await queries.communityBatchForumReads.batchReadForumThreadIncludes(db, {
      parentChannelId: channelId,
      parentMessageIds,
      threadIds,
      includeParentMessages: input.includes.has("parentMessage"),
      includeFirstMessages: input.includes.has("firstMessage"),
      includeTags: input.includes.has("tags"),
      includeParticipants: input.includes.has("participants"),
      participantsLimitPerChannel: 5,
    })
    return {
      threads,
      parentMessages: included.parentMessages,
      firstMessages: included.firstMessages,
      tags: included.tags,
      participants: included.participants,
      hasMore,
      nextCursor,
    }
  }
  const [parentMessages, firstMessages, tags, participants] = await Promise.all([
    input.includes.has("parentMessage")
      ? queries.communityMessage.getMessagesByIdsInScope(db, parentMessageIds, { channelId })
      : Promise.resolve([]),
    input.includes.has("firstMessage")
      ? queries.communityMessage.getFirstMessageResourcesByChannelIds(db, threadIds)
      : Promise.resolve([]),
    input.includes.has("tags")
      ? queries.communityMessageTag.listTagsForMessages(db, parentMessageIds)
      : Promise.resolve([]),
    input.includes.has("participants")
      ? queries.communityThread.listParticipantsForChannels(db, threadIds, 5)
      : Promise.resolve([]),
  ])
  return { threads, parentMessages, firstMessages, tags, participants, hasMore, nextCursor }
}

export interface ApiThreadsIncluded {
  messages: Array<Parameters<typeof mapMessageForApi>[0] & { channelId: string; replyToId: string | null }>
  tags: Array<{ messageId: string; tag: string }>
  participants: Awaited<ReturnType<typeof queries.communityThread.listParticipantsForChannels>>
}

export async function readCommunityThreadsResource(
  db: Database,
  userId: string,
  channel: unknown,
  threads: unknown[],
  included?: ApiThreadsIncluded,
  page = { nextCursor: null as string | null, hasMore: false },
  contract: CommunityContract = COMMUNITY_CONTRACT_VERSION,
  mediaEdge?: ApiMediaEdgeContext,
) {
  const parent = communityChannelResourceFromStorage(channel)
  const children = threads.map(communityChannelResourceFromStorage)
  if (
    children.some(
      (child) => child.parentChannelId !== parent.id || child.serverId !== parent.serverId,
    )
  ) {
    throw new Error("Thread resource scope mismatch")
  }
  const items = included?.messages ?? []
  const childById = new Map(children.map((child) => [child.id, child]))
  if (
    items.some(
      (item) =>
        item.channelId !== parent.id && !childById.has(item.channelId),
    )
  ) {
    throw new Error("Included message scope mismatch")
  }
  const participants = threadParticipantResources(
    (included?.participants ?? []).map((row) => ({
      channelId: row.channelId,
      userId: row.userId,
      isCreator: childById.get(row.channelId)?.creatorId === row.userId,
      participantCount: "participantCount" in row ? Number(row.participantCount) : undefined,
      profile: resourceProfile({
        id: row.userId,
        name: CommunityResourceProfileSchema.shape.name.parse(row.userName),
        discriminator: row.discriminator,
        avatar: canonicalCommunityUserImage(row.userId, row.userImage, row.userAvatarVersion),
        avatarVersion: row.userAvatarVersion,
      }),
    })),
  )
  const participantProfileIds = new Set(participants.profiles.map((profile) => profile.id))
  const initialAuthorIds = [
    ...new Set(
      items
        .map((item) => item.authorId)
        .filter((id): id is string => !!id && !participantProfileIds.has(id)),
    ),
  ]
  const replyIds = items.flatMap((item) => (item.replyToId ? [item.replyToId] : []))
  const ids = items.map((item) => item.id)
  const scopeIds = [parent.id, ...children.map((child) => child.id)]
  const contextForChannel = await loadApiMessageContext(
    db,
    userId,
    ids,
    () => queries.communityMessage.getMessagesByIdsInChannels(db, replyIds, scopeIds),
    {
      replyTarget: { replyIds, channelIds: scopeIds },
      ...(initialAuthorIds.length > 0 ? { authorProfileIds: initialAuthorIds } : {}),
      serverId: parent.serverId ?? null,
      mediaEdge,
    },
  )
  const messages = items.map((item) =>
    mapMessageForApi(item, contextForChannel(item.channelId), contract, item.channelId),
  )
  const seenChannelIds = new Set<string>()
  const relatedById = new Map<string, (typeof messages)[number]>()
  for (const item of items) {
    if (seenChannelIds.has(item.channelId)) continue
    seenChannelIds.add(item.channelId)
    for (const message of contextForChannel(item.channelId).relatedMessages ?? []) {
      relatedById.set(message.id, message)
    }
  }
  messages.push(...relatedById.values())
  const hasPrefetchedProfiles =
    items.length > 0 && contextForChannel(items[0]!.channelId).prefetchedProfiles !== undefined
  const prefetchedProfiles = hasPrefetchedProfiles
    ? (contextForChannel(items[0]!.channelId).prefetchedProfiles ?? [])
    : []
  const resolvedProfileIds = new Set([
    ...participantProfileIds,
    ...(hasPrefetchedProfiles ? initialAuthorIds : []),
    ...prefetchedProfiles.map((profile) => profile.id),
  ])
  const missingAuthorIds = [
    ...new Set(
      items
        .flatMap((item) => [
          item.authorId,
          ...(item.replyToId
            ? [contextForChannel(item.channelId).replyMap.get(item.replyToId)?.authorId]
            : []),
        ])
        .filter((id): id is string => !!id && !resolvedProfileIds.has(id)),
    ),
  ]
  const deltaAuthorProfiles =
    missingAuthorIds.length > 0
      ? await readCommunityResourceProfiles(
          db,
          missingAuthorIds,
          scopeForChannel(userId, parent),
        )
      : []
  return communityReadSchemas(contract).threads.parse({
    contractVersion: contract,
    channelId: parent.id,
    channel: parent,
    threads: children,
    included: {
      messages,
      ...participants,
      profiles: [...participants.profiles, ...prefetchedProfiles, ...deltaAuthorProfiles],
      tags: included?.tags ?? [],
    },
    page,
  })
}
