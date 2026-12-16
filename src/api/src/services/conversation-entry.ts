import { canonicalCommunityUserImage, COMMUNITY_CONTRACT_VERSION, COMMUNITY_CONVERSATION_ANCHOR_MISSING, COMMUNITY_RESOURCE_CONTRACT_VERSION, communityChannelResourceFromStorage, CommunityConversationEntryReadSchema, communityReadSchemas, CommunityResourceProfileSchema, CommunityThreadsReadSchema, FORUM_ARCHIVE_TAG, type CommunityContract, type CommunityConversationEntryRead, type CommunityMemberRelation, type CommunityResourceProfile, type CommunityThreadsRead } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { resolveMessagePageRefs } from "./channel-ref-target"
import {
  loadApiMessageContext,
  mapMessageForApi,
  readCommunityMessageProfiles,
  readCommunityMessageResource,
  readCommunityResourceProfiles,
  type ApiResourceProfileReader,
} from "./message-payload"
import {
  communityMessagesReadFromPage,
  encodeForumCreatedAtCursor,
  readCommunityMessageWindow,
  type ApiForumFeedCursor,
  type parseCommunityMessageWindow,
} from "./message-window"
import { canCommunicateInServerChannel } from "./permissions"
import { readArchivedForumPost, type ApiDoorTarget } from "./resolve-ref"

export function resourceProfile(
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

interface SeedableProfileReader {
  read: ApiResourceProfileReader
  seed: (profiles: readonly CommunityResourceProfile[]) => void
  knownIds: () => Set<string>
}

function createCommunityResourceProfileReader(db: Database): SeedableProfileReader {
  const pending = new Map<string, Promise<CommunityResourceProfile | undefined>>()
  const read: ApiResourceProfileReader = async (userIds) => {
    const ids = [...new Set(userIds)]
    const missing = ids.filter((id) => !pending.has(id))
    if (missing.length) {
      const batch = readCommunityResourceProfiles(db, missing).then(
        (profiles) => new Map(profiles.map((profile) => [profile.id, profile])),
      )
      for (const id of missing) {
        const value = batch.then((profiles) => profiles.get(id))
        pending.set(id, value)
        void value.catch(() => {
          if (pending.get(id) === value) pending.delete(id)
        })
      }
    }
    const profiles = await Promise.all(ids.map((id) => pending.get(id)!))
    return profiles.filter((profile): profile is CommunityResourceProfile => profile !== undefined)
  }
  const seed = (profiles: readonly CommunityResourceProfile[]) => {
    for (const profile of profiles) {
      if (!pending.has(profile.id)) {
        pending.set(profile.id, Promise.resolve(profile))
      }
    }
  }
  const knownIds = () => new Set(pending.keys())
  return { read, seed, knownIds }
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
  },
) {
  const shouldReadPins = Boolean(input.userId && input.tag !== FORUM_ARCHIVE_TAG)
  const maxDefaultPinned = shouldReadPins
    ? (queries.communityThreadPin.THREAD_PIN_MAX_PER_PARENT ?? 5)
    : 0
  const initialLimit = input.pageSize + maxDefaultPinned + 1
  const [pinnedRows, initialRows] = await Promise.all([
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
  const ids = items.map((item) => item.id)
  const scopeIds = [parent.id, ...children.map((child) => child.id)]
  const contextForChannel = await loadApiMessageContext(db, userId, ids, () =>
    queries.communityMessage.getMessagesByIdsInChannels(
      db,
      items.flatMap((item) => (item.replyToId ? [item.replyToId] : [])),
      scopeIds,
    ),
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
  const profileIds = new Set(participants.profiles.map((profile) => profile.id))
  const authorIds = [
    ...new Set(
      items
        .flatMap((item) => [
          item.authorId,
          ...(item.replyToId
            ? [contextForChannel(item.channelId).replyMap.get(item.replyToId)?.authorId]
            : []),
        ])
        .filter((id): id is string => !!id && !profileIds.has(id)),
    ),
  ]
  const authorProfiles = await readCommunityResourceProfiles(db, authorIds)
  return communityReadSchemas(contract).threads.parse({
    contractVersion: contract,
    channelId: parent.id,
    channel: parent,
    threads: children,
    included: {
      messages,
      ...participants,
      profiles: [...participants.profiles, ...authorProfiles],
      tags: included?.tags ?? [],
    },
    page,
  })
}

export interface ApiConversationEntryInput {
  viewerId: string
  target: ApiDoorTarget
  window: ReturnType<typeof parseCommunityMessageWindow>
  preferTail: boolean
  newAfterSeq?: number
  tag?: string
  includeRefs?: boolean
}

function formatPeerProfile(viewerId: string, peer: CommunityResourceProfile | undefined) {
  if (!peer) throw new Error("Conversation peer resource missing")
  if (peer.kind === "bot") {
    return {
      ...peer,
      kind: "bot" as const,
      ...(peer.ownerUserId === viewerId ? { ownerUserId: viewerId, ownedByViewer: true } : {}),
    }
  }
  return { ...peer, kind: "human" as const }
}

async function readPeer(
  viewerId: string,
  peerId: string,
  readProfiles: ApiResourceProfileReader,
) {
  const [peer] = await withD1Retry(() => readProfiles([peerId]), {
    route: "community/messages:entry-peer",
  })
  return formatPeerProfile(viewerId, peer)
}

async function readOpener(db: Database, viewerId: string, channelId: string, messageId: string) {
  const [message] = await withD1Retry(
    () => queries.communityMessage.getMessagesByIdsInScope(db, [messageId], { channelId }),
    { route: "community/messages:entry-opener" },
  )
  return message
    ? readCommunityMessageResource(db, viewerId, message, COMMUNITY_RESOURCE_CONTRACT_VERSION)
    : undefined
}

async function readParent(db: Database, viewerId: string, channelId: string) {
  const parent = await withD1Retry(
    () => queries.communityChannel.getChannelForMember(db, channelId, viewerId),
    { route: "community/messages:entry-parent" },
  )
  return parent ? communityChannelResourceFromStorage(parent) : undefined
}

async function readEntryWindow(
  db: Database,
  input: ApiConversationEntryInput,
  readProfiles: ApiResourceProfileReader,
) {
  const { viewerId, target, window, preferTail, newAfterSeq, tag } = input
  const channelId = target.target.channelId
  if (newAfterSeq !== undefined && (!Number.isSafeInteger(newAfterSeq) || newAfterSeq < 0)) {
    return { ok: false as const, status: 400 as const, error: "invalid New snapshot" }
  }
  const hasExplicitAnchor = Boolean(window.anchorId || window.anchorSeq !== undefined)
  const readStatePromise = withD1Retry(
    () => queries.communityReadState.getChannelReadStateSnapshot(db, { userId: viewerId, channelId }),
    { route: "community/messages:entry-read-state" },
  )
  const toReadState = (
    row: Awaited<typeof readStatePromise>["readState"],
  ): {
    channelId: string
    lastReadMessageId: string | null
    lastReadAt: string | null
    lastReadSeq: number
  } => ({
    channelId,
    lastReadMessageId: row?.lastReadMessageId ?? null,
    lastReadAt: row?.lastReadAt ?? null,
    lastReadSeq: row?.lastReadSeq ?? 0,
  })
  if (target.access.channel.type === "forum" && !hasExplicitAnchor) {
    const [{ readState: row, revision }, page] = await Promise.all([
      readStatePromise,
      readCommunityForumRows(db, channelId, {
        userId: viewerId,
        tag,
        pageSize: window.pageSize,
        includes: new Set(["parentMessage", "firstMessage", "tags", "participants"]),
      }),
    ])
    const readState = toReadState(row)
    const boundarySeq = newAfterSeq ?? readState.lastReadSeq
    if (boundarySeq > readState.lastReadSeq) {
      return {
        ok: false as const,
        status: 400 as const,
        error: "New snapshot exceeds the conversation receipt",
      }
    }
    const forumFeed = CommunityThreadsReadSchema.parse(
      await readCommunityThreadsResource(
        db,
        viewerId,
        target.access.channel,
        page.threads,
        {
          messages: [...page.parentMessages, ...page.firstMessages],
          tags: page.tags,
          participants: page.participants,
        },
        { hasMore: page.hasMore, nextCursor: page.nextCursor ?? null },
        COMMUNITY_RESOURCE_CONTRACT_VERSION,
      ),
    )
    return {
      ok: true as const,
      page: {
        messages: [],
        relatedMessages: [],
        profiles: [],
        latestSeq: readState.lastReadSeq,
        hasMoreOlder: false,
        hasMoreNewer: false,
        surfaceReceipt: { channelId, surfaceKind: "forum" as const },
      },
      readState,
      revision,
      newBoundary: { afterSeq: boundarySeq, target: null },
      selection: { reason: "tail" as const, anchorMessageId: null },
      forumFeed,
    }
  }
  const canParallelizeWindow = hasExplicitAnchor || preferTail
  let readState: ReturnType<typeof toReadState>
  let revision: number
  let anchorId: string | undefined
  let selection: CommunityConversationEntryRead["selection"]
  let result: Awaited<ReturnType<typeof readCommunityMessageWindow>>
  if (canParallelizeWindow) {
    anchorId = window.anchorId
    selection = {
      reason: hasExplicitAnchor ? "explicit_anchor" : "tail",
      anchorMessageId: anchorId ?? null,
    }
    const [snapshot, windowResult] = await Promise.all([
      readStatePromise,
      readCommunityMessageWindow(db, {
        viewerId,
        target,
        window: { ...window, anchorId },
        contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
        tag,
        readProfiles,
      }),
    ])
    readState = toReadState(snapshot.readState)
    revision = snapshot.revision
    result = windowResult
  } else {
    const snapshot = await readStatePromise
    readState = toReadState(snapshot.readState)
    revision = snapshot.revision
    anchorId = readState.lastReadMessageId ?? undefined
    selection = {
      reason: anchorId ? "read_pointer" : "tail",
      anchorMessageId: anchorId ?? null,
    }
    result = await readCommunityMessageWindow(db, {
      viewerId,
      target,
      window: { ...window, anchorId },
      contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      tag,
      readProfiles,
    })
  }
  const boundarySeq = newAfterSeq ?? readState.lastReadSeq
  if (!result.ok && !hasExplicitAnchor && anchorId) {
    selection = { reason: "read_pointer_missing", anchorMessageId: null }
    result = await readCommunityMessageWindow(db, {
      viewerId,
      target,
      window: { ...window, anchorId: undefined, anchorSeq: undefined },
      contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      tag,
      readProfiles,
    })
  }
  if (!result.ok) {
    return {
      ...result,
      ...(hasExplicitAnchor ? { details: [COMMUNITY_CONVERSATION_ANCHOR_MISSING] } : {}),
    }
  }
  if (window.anchorSeq !== undefined && result.resolvedAnchorId) {
    selection = { reason: "explicit_anchor", anchorMessageId: result.resolvedAnchorId }
  }
  if (boundarySeq > Math.max(readState.lastReadSeq, result.page.latestSeq)) {
    return {
      ok: false as const,
      status: 400 as const,
      error: "New snapshot exceeds the conversation receipt",
    }
  }
  const newTarget =
    target.access.channel.type === "forum" || boundarySeq >= result.page.latestSeq
      ? null
      : target.access.channel.type === "work_thread"
        ? await withD1Retry(
            () =>
              queries.communityWorkThread.getFirstWorkTurnMessageAfterSeq(db, {
                channelId,
                ownerUserId: viewerId,
                afterSeq: boundarySeq,
                throughSeq: result.page.latestSeq,
              }),
            { route: "community/messages:entry-new-target" },
          )
        : await withD1Retry(
            () =>
              queries.communityMessage.getFirstPeerMessageAfterSeq(db, {
                channelId,
                viewerId,
                afterSeq: boundarySeq,
                throughSeq: result.page.latestSeq,
              }),
            { route: "community/messages:entry-new-target" },
          )
  return {
    ok: true as const,
    page: result.page,
    readState,
    revision,
    newBoundary: { afterSeq: boundarySeq, target: newTarget },
    selection,
  }
}

export async function readCommunityConversationEntry(
  db: Database,
  input: ApiConversationEntryInput,
): Promise<
  | { ok: true; entry: CommunityConversationEntryRead }
  | { ok: false; status: 400 | 403 | 404; error: string; details?: string[] }
> {
  const { viewerId, target, window, preferTail, newAfterSeq, tag } = input
  if (window.cursor || window.since) {
    return { ok: false, status: 400, error: "entry requires an initial message window" }
  }
  if (newAfterSeq !== undefined && (!Number.isSafeInteger(newAfterSeq) || newAfterSeq < 0)) {
    return { ok: false, status: 400, error: "invalid New snapshot" }
  }
  const channel = communityChannelResourceFromStorage(target.access.channel)
  const channelId = target.target.channelId
  if (channel.id !== channelId) throw new Error("Conversation entry target mismatch")
  const prefetchedParent =
    target.access.surface === "channel" ? target.access.parentChannel : undefined
  const archivedPost =
    target.archivedForumPost
    ?? (channel.archived
      ? await readArchivedForumPost(db, viewerId, channel, prefetchedParent)
      : undefined)
  if (channel.archived && !archivedPost) {
    return { ok: false, status: 403, error: "channel is archived" }
  }
  const profileReader = createCommunityResourceProfileReader(db)
  const readProfiles = profileReader.read
  const hasExplicitAnchor = Boolean(window.anchorId || window.anchorSeq !== undefined)
  const isForumFeedEntry = target.access.channel.type === "forum" && !hasExplicitAnchor
  const canSendFromAccess = target.access.canSend
  const parentFromAccess =
    archivedPost?.parent
    ?? (prefetchedParent ? communityChannelResourceFromStorage(prefetchedParent) : undefined)
  const canEntryBatch =
    !isForumFeedEntry
    && typeof (db as unknown as { select?: unknown })?.select === "function"
    && typeof queries.communityBatchEntryReads?.batchReadEntryCore === "function"

  let read: Awaited<ReturnType<typeof readEntryWindow>>
  let canSend: boolean
  let peer: Awaited<ReturnType<typeof readPeer>> | null
  let opener: Awaited<ReturnType<typeof readCommunityMessageResource>> | undefined
  let openerProfiles: CommunityResourceProfile[] = []
  let parent: ReturnType<typeof communityChannelResourceFromStorage> | undefined
  let threadPinnedAt: string | null | undefined

  if (canEntryBatch) {
    const mode =
      preferTail && !hasExplicitAnchor
        ? ({ kind: "tail", limit: window.pageSize + 1, ...(tag ? { tag } : {}) } as const)
        : window.anchorId
          ? ({ kind: "anchor_id", anchorId: window.anchorId } as const)
          : window.anchorSeq !== undefined
            ? ({ kind: "anchor_seq", anchorSeq: window.anchorSeq } as const)
            : ({ kind: "read_pointer" } as const)
    const needsOpenerFetch = Boolean(
      !archivedPost && channel.parentChannelId && channel.parentMessageId,
    )
    const needsThreadPin = channel.type === "thread" && Boolean(channel.serverId)
    const dmPeerId = target.access.surface === "dm" ? target.access.dm.otherUserId : undefined

    const [core, resolvedCanSend, resolvedParent] = await Promise.all([
      withD1Retry(
        () =>
          queries.communityBatchEntryReads.batchReadEntryCore(db, {
            viewerId,
            channelId,
            mode,
            ...(needsOpenerFetch
              ? {
                  opener: {
                    parentChannelId: channel.parentChannelId!,
                    parentMessageId: channel.parentMessageId!,
                  },
                }
              : {}),
            ...(archivedPost ? { archivedOpenerId: archivedPost.opener.id } : {}),
            ...(needsThreadPin ? { includeThreadPin: true } : {}),
            ...(dmPeerId ? { peerUserId: dmPeerId } : {}),
          }),
        { route: "community/messages:entry-core" },
      ),
      canSendFromAccess !== undefined
        ? Promise.resolve(canSendFromAccess)
        : target.access.surface === "dm"
          ? queries.communityFriendship.areFriends(db, viewerId, target.access.dm.otherUserId)
          : target.access.surface === "channel" && target.access.channel.serverId
            ? canCommunicateInServerChannel(db, target.access.channel, viewerId)
            : Promise.resolve(true),
      parentFromAccess !== undefined
        ? Promise.resolve(parentFromAccess)
        : channel.parentChannelId
          ? readParent(db, viewerId, channel.parentChannelId)
          : Promise.resolve(undefined),
    ])

    canSend = resolvedCanSend
    parent = resolvedParent
    threadPinnedAt = core.threadPinnedAt
    if (dmPeerId) {
      if (core.peerProfile) profileReader.seed([core.peerProfile])
      peer = formatPeerProfile(viewerId, core.peerProfile ?? undefined)
    } else {
      peer = null
    }

    const readState = {
      channelId,
      lastReadMessageId: core.readState?.lastReadMessageId ?? null,
      lastReadAt: core.readState?.lastReadAt ?? null,
      lastReadSeq: core.readState?.lastReadSeq ?? 0,
    }
    const revision = core.revision
    const boundarySeq = newAfterSeq ?? readState.lastReadSeq
    const openerRow = archivedPost ? archivedPost.opener : (core.openerRow ?? undefined)
    const entryBatch = {
      ...(openerRow ? { extraInitialProfileIds: [openerRow.authorId] } : {}),
      cachedProfileIds: profileReader.knownIds(),
      seedProfiles: profileReader.seed,
      ...(openerRow?.replyToId
        ? { openerReplyTo: { parentChannelId: openerRow.channelId, replyToId: openerRow.replyToId } }
        : {}),
      ...(target.access.channel.type !== "forum"
        ? {
            newBoundary: {
              afterSeq: boundarySeq,
              isWorkThread: target.access.channel.type === "work_thread",
            },
          }
        : {}),
    }

    let anchorId: string | undefined
    let selection: CommunityConversationEntryRead["selection"]
    if (hasExplicitAnchor) {
      anchorId = window.anchorId
      selection = { reason: "explicit_anchor", anchorMessageId: anchorId ?? null }
    } else if (preferTail) {
      selection = { reason: "tail", anchorMessageId: null }
    } else {
      anchorId = readState.lastReadMessageId ?? undefined
      selection = { reason: anchorId ? "read_pointer" : "tail", anchorMessageId: anchorId ?? null }
    }

    let result = await readCommunityMessageWindow(db, {
      viewerId,
      target,
      window: { ...window, anchorId },
      contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      tag,
      readProfiles,
      ...(mode.kind === "tail" ? { prefetchedTailRows: core.tailRows } : {}),
      ...(mode.kind === "anchor_id" || mode.kind === "anchor_seq"
        ? { hasPrefetchedAnchor: true, prefetchedAnchor: core.anchorRow ?? null }
        : {}),
      entryBatch,
    })
    if (!result.ok && !hasExplicitAnchor && anchorId) {
      selection = { reason: "read_pointer_missing", anchorMessageId: null }
      result = await readCommunityMessageWindow(db, {
        viewerId,
        target,
        window: { ...window, anchorId: undefined, anchorSeq: undefined },
        contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
        tag,
        readProfiles,
        entryBatch,
      })
    }
    if (!result.ok) {
      return {
        ...result,
        ...(hasExplicitAnchor ? { details: [COMMUNITY_CONVERSATION_ANCHOR_MISSING] } : {}),
      }
    }
    if (window.anchorSeq !== undefined && result.resolvedAnchorId) {
      selection = { reason: "explicit_anchor", anchorMessageId: result.resolvedAnchorId }
    }
    if (boundarySeq > Math.max(readState.lastReadSeq, result.page.latestSeq)) {
      return {
        ok: false,
        status: 400,
        error: "New snapshot exceeds the conversation receipt",
      }
    }
    const newTarget =
      target.access.channel.type === "forum" || boundarySeq >= result.page.latestSeq
        ? null
        : result.hasBatchedNewBoundaryTarget
          ? result.newBoundaryTarget && result.newBoundaryTarget.seq <= result.page.latestSeq
            ? result.newBoundaryTarget
            : null
          : target.access.channel.type === "work_thread"
            ? await withD1Retry(
                () =>
                  queries.communityWorkThread.getFirstWorkTurnMessageAfterSeq(db, {
                    channelId,
                    ownerUserId: viewerId,
                    afterSeq: boundarySeq,
                    throughSeq: result.page.latestSeq,
                  }),
                { route: "community/messages:entry-new-target" },
              )
            : await withD1Retry(
                () =>
                  queries.communityMessage.getFirstPeerMessageAfterSeq(db, {
                    channelId,
                    viewerId,
                    afterSeq: boundarySeq,
                    throughSeq: result.page.latestSeq,
                  }),
                { route: "community/messages:entry-new-target" },
              )
    read = {
      ok: true,
      page: result.page,
      readState,
      revision,
      newBoundary: { afterSeq: boundarySeq, target: newTarget },
      selection,
    }

    if (openerRow) {
      opener = await readCommunityMessageResource(
        db,
        viewerId,
        openerRow,
        COMMUNITY_RESOURCE_CONTRACT_VERSION,
        {
          prefetchedContext: {
            attachments: core.openerAttachments,
            reactionsByMessage: core.openerReactionsByMessage,
            replyRows: result.openerReplyRows ?? [],
          },
        },
      )
      openerProfiles = await readCommunityMessageProfiles(
        db,
        [opener.message, ...opener.relatedMessages],
        readProfiles,
      )
    }
  } else {
    const loadOpenerWithProfiles = async () => {
      const resolvedOpener = archivedPost
        ? await readCommunityMessageResource(
            db,
            viewerId,
            archivedPost.opener,
            COMMUNITY_RESOURCE_CONTRACT_VERSION,
          )
        : channel.parentChannelId && channel.parentMessageId
          ? await readOpener(db, viewerId, channel.parentChannelId, channel.parentMessageId)
          : undefined
      if (!resolvedOpener) return undefined
      const resolvedProfiles = await readCommunityMessageProfiles(
        db,
        [resolvedOpener.message, ...resolvedOpener.relatedMessages],
        readProfiles,
      )
      return { opener: resolvedOpener, openerProfiles: resolvedProfiles }
    }
    const [
      fallbackRead,
      fallbackCanSend,
      fallbackPeer,
      openerResult,
      fallbackParent,
      fallbackThreadPinnedAt,
    ] = await Promise.all([
      readEntryWindow(db, input, readProfiles),
      canSendFromAccess !== undefined
        ? Promise.resolve(canSendFromAccess)
        : target.access.surface === "dm"
          ? queries.communityFriendship.areFriends(db, viewerId, target.access.dm.otherUserId)
          : target.access.surface === "channel" && target.access.channel.serverId
            ? canCommunicateInServerChannel(db, target.access.channel, viewerId)
            : Promise.resolve(true),
      target.access.surface === "dm"
        ? readPeer(viewerId, target.access.dm.otherUserId, readProfiles)
        : Promise.resolve(null),
      loadOpenerWithProfiles(),
      parentFromAccess !== undefined
        ? Promise.resolve(parentFromAccess)
        : channel.parentChannelId
          ? readParent(db, viewerId, channel.parentChannelId)
          : Promise.resolve(undefined),
      channel.type === "thread" && channel.serverId
        ? queries.communityThreadPin.getThreadPin(db, viewerId, channelId)
        : Promise.resolve(undefined),
    ])
    if (!fallbackRead.ok) return fallbackRead
    read = fallbackRead
    canSend = fallbackCanSend
    peer = fallbackPeer
    opener = openerResult?.opener
    openerProfiles = openerResult?.openerProfiles ?? []
    parent = fallbackParent
    threadPinnedAt = fallbackThreadPinnedAt
  }
  if (!read.ok) return read
  if (archivedPost && opener) {
    opener.message.thread = {
      id: channel.id,
      name: channel.name,
      messageCount: channel.messageCount,
      tags: archivedPost.tags,
    }
  }
  const hydratedChannel =
    threadPinnedAt !== undefined ? { ...channel, pinnedAt: threadPinnedAt } : channel
  const profiles = [
    ...new Map([...read.page.profiles, ...openerProfiles].map((profile) => [profile.id, profile])).values(),
  ]
  const rootMessageIds = new Set(
    read.page.messages.map((root) => (root as { id: string }).id),
  )
  const refMessages = input.includeRefs
    ? [
        ...(read.page.messages as Array<{ content?: string | null }>),
        ...(read.page.relatedMessages ?? []),
        ...(opener ? [opener.message, ...opener.relatedMessages] : []),
        ...("forumFeed" in read && read.forumFeed ? read.forumFeed.included.messages : []),
      ]
    : []
  const refs = input.includeRefs ? await resolveMessagePageRefs(db, viewerId, refMessages) : undefined
  return {
    ok: true,
    entry: CommunityConversationEntryReadSchema.parse({
      ...communityMessagesReadFromPage(channelId, read.page),
      profiles,
      viewerId,
      channel: hydratedChannel,
      peer,
      ...(refs ? { refs } : {}),
      ...(opener
        ? {
            opener: opener.message,
            relatedMessages: [
              ...new Map(
                [...(read.page.relatedMessages ?? []), ...opener.relatedMessages]
                  .filter(
                    (message) =>
                      !rootMessageIds.has(message.id)
                      && message.id !== opener.message.id,
                  )
                  .map((message) => [message.id, message]),
              ).values(),
            ],
          }
        : {}),
      ...(parent ? { parent } : {}),
      readState: read.readState,
      readStateRevision: read.revision,
      newBoundary: read.newBoundary,
      selection: read.selection,
      ...("forumFeed" in read ? { forumFeed: read.forumFeed } : {}),
      access: {
        channelId,
        canRead: true,
        canSend,
        canCreateDiscussion:
          canSend
          && !channel.parentChannelId
          && (channel.type === "text" || channel.type === "forum" || channel.type === "group_dm"),
      },
    }),
  }
}
