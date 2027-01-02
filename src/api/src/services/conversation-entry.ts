import {
  COMMUNITY_CONVERSATION_ANCHOR_MISSING,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  communityChannelResourceFromStorage,
  CommunityConversationEntryReadSchema,
  CommunityThreadsReadSchema,
  FORUM_ARCHIVE_TAG,
  scopeForChannel,
  type ActorVisibilityScope,
  type CommunityConversationEntryRead,
  type CommunityResourceProfile,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { channelRowFromKernelHead, resolveAndAuthorize } from "@alook/shared/messaging-kernel"
import { mergeIncrementalMessagePageRefs, resolveMessagePageRefs } from "./channel-ref-target"
import {
  readCommunityForumRows,
  readCommunityThreadsResource,
} from "./forum-threads-read"
import {
  readCommunityMessageProfiles,
  readCommunityMessageResource,
  readCommunityResourceProfiles,
  type ApiResourceProfileReader,
} from "./message-payload"
import {
  communityMessagesReadFromPage,
  readCommunityMessageWindow,
  type parseCommunityMessageWindow,
} from "./message-window"
import { canCommunicateInServerChannel } from "./permissions"
import { readArchivedForumPost, type ApiDoorTarget } from "./resolve-ref"

export {
  readCommunityForumRows,
  readCommunityThreadsResource,
} from "./forum-threads-read"

interface SeedableProfileReader {
  read: ApiResourceProfileReader
  seed: (profiles: readonly CommunityResourceProfile[]) => void
  knownIds: () => Set<string>
}

function createCommunityResourceProfileReader(
  db: Database,
  scope: ActorVisibilityScope,
): SeedableProfileReader {
  const pending = new Map<string, Promise<CommunityResourceProfile | undefined>>()
  const read: ApiResourceProfileReader = async (userIds) => {
    const ids = [...new Set(userIds)]
    const missing = ids.filter((id) => !pending.has(id))
    if (missing.length) {
      const batch = readCommunityResourceProfiles(db, missing, scope).then(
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

type EntryReadState = {
  channelId: string
  lastReadMessageId: string | null
  lastReadAt: string | null
  lastReadSeq: number
}

type MessageWindowExtraOptions = Omit<
  Parameters<typeof readCommunityMessageWindow>[1],
  "viewerId" | "target" | "window" | "contract" | "tag" | "readProfiles"
>

const newSnapshotExceedsError = () => ({
  ok: false as const,
  status: 400 as const,
  error: "New snapshot exceeds the conversation receipt",
})

function normalizeReadState(
  channelId: string,
  row:
    | Awaited<
        ReturnType<typeof queries.communityReadState.getChannelReadStateSnapshot>
      >["readState"]
    | null
    | undefined,
): EntryReadState {
  return {
    channelId,
    lastReadMessageId: row?.lastReadMessageId ?? null,
    lastReadAt: row?.lastReadAt ?? null,
    lastReadSeq: row?.lastReadSeq ?? 0,
  }
}

function resolveInitialSelection(
  hasExplicitAnchor: boolean,
  preferTail: boolean,
  windowAnchorId: string | undefined,
  lastReadMessageId?: string | null,
): { anchorId: string | undefined; selection: CommunityConversationEntryRead["selection"] } {
  if (hasExplicitAnchor) {
    return {
      anchorId: windowAnchorId,
      selection: { reason: "explicit_anchor", anchorMessageId: windowAnchorId ?? null },
    }
  }
  if (preferTail) {
    return { anchorId: undefined, selection: { reason: "tail", anchorMessageId: null } }
  }
  const anchorId = lastReadMessageId ?? undefined
  return {
    anchorId,
    selection: { reason: anchorId ? "read_pointer" : "tail", anchorMessageId: anchorId ?? null },
  }
}

async function loadOpenerWithProfiles(
  db: Database,
  viewerId: string,
  openerRow: Parameters<typeof readCommunityMessageResource>[2] | undefined,
  readProfiles: ApiResourceProfileReader,
  options?: Parameters<typeof readCommunityMessageResource>[4],
) {
  if (!openerRow) return undefined
  const opener = await readCommunityMessageResource(
    db,
    viewerId,
    openerRow,
    COMMUNITY_RESOURCE_CONTRACT_VERSION,
    options,
  )
  const openerProfiles = await readCommunityMessageProfiles(
    db,
    [opener.message, ...opener.relatedMessages],
    readProfiles,
  )
  return { opener, openerProfiles }
}

async function readParent(db: Database, viewerId: string, channelId: string) {
  const res = await withD1Retry(
    () => resolveAndAuthorize(db, { kind: "channel_id", channelId, accountId: viewerId }),
    { route: "community/messages:entry-parent" },
  )
  return res.ok ? communityChannelResourceFromStorage(channelRowFromKernelHead(res.resolved.channel)) : undefined
}

async function finalizeEntryMessageWindow(
  db: Database,
  input: ApiConversationEntryInput,
  readProfiles: ApiResourceProfileReader,
  state: {
    readState: EntryReadState
    revision: number
    anchorId: string | undefined
    selection: CommunityConversationEntryRead["selection"]
    result: Awaited<ReturnType<typeof readCommunityMessageWindow>>
    retryOpts?: MessageWindowExtraOptions
  },
) {
  const { viewerId, target, window, newAfterSeq, tag } = input
  const channelId = target.target.channelId
  const hasExplicitAnchor = Boolean(window.anchorId || window.anchorSeq !== undefined)
  const { readState, revision, anchorId } = state
  let { selection, result } = state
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
      ...state.retryOpts,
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
    return newSnapshotExceedsError()
  }
  const newTarget =
    target.access.channel.type === "forum" || boundarySeq >= result.page.latestSeq
      ? null
      : result.hasBatchedNewBoundaryTarget
        ? result.newBoundaryTarget && result.newBoundaryTarget.seq <= result.page.latestSeq
          ? result.newBoundaryTarget
          : null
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
    openerReplyRows: result.openerReplyRows,
  }
}

async function readEntryWindow(
  db: Database,
  input: ApiConversationEntryInput,
  readProfiles: ApiResourceProfileReader,
) {
  const { viewerId, target, window, preferTail, newAfterSeq, tag } = input
  const channelId = target.target.channelId
  const hasExplicitAnchor = Boolean(window.anchorId || window.anchorSeq !== undefined)

  if (target.access.channel.type === "forum" && !hasExplicitAnchor) {
    const canForumBatch =
      typeof (db as unknown as { select?: unknown })?.select === "function"
      && typeof queries.communityBatchForumReads?.batchReadForumEntryCore === "function"
    const forumRowOptions = {
      userId: viewerId,
      tag,
      pageSize: window.pageSize,
      includes: new Set(["parentMessage", "firstMessage", "tags", "participants"]),
    }
    let readState: EntryReadState
    let revision: number
    let boundarySeq: number
    let page: Awaited<ReturnType<typeof readCommunityForumRows>>
    if (canForumBatch) {
      const shouldReadPins = Boolean(viewerId && tag !== FORUM_ARCHIVE_TAG)
      const maxDefaultPinned = shouldReadPins
        ? (queries.communityThreadPin.THREAD_PIN_MAX_PER_PARENT ?? 5)
        : 0
      const core = await withD1Retry(
        () =>
          queries.communityBatchForumReads.batchReadForumEntryCore(db, {
            viewerId,
            parentChannelId: channelId,
            ...(tag ? { tag } : {}),
            limit: window.pageSize + maxDefaultPinned + 1,
            includeReadState: true,
          }),
        { route: "community/messages:entry-forum-core" },
      )
      readState = normalizeReadState(channelId, core.readState)
      revision = core.revision
      boundarySeq = newAfterSeq ?? readState.lastReadSeq
      if (boundarySeq > readState.lastReadSeq) return newSnapshotExceedsError()
      page = await readCommunityForumRows(db, channelId, {
        ...forumRowOptions,
        prefetchedCore: { pinnedRows: core.pinnedRows, initialRows: core.initialRows },
      })
    } else {
      const [{ readState: row, revision: rev }, fallbackPage] = await Promise.all([
        withD1Retry(
          () => queries.communityReadState.getChannelReadStateSnapshot(db, { userId: viewerId, channelId }),
          { route: "community/messages:entry-read-state" },
        ),
        readCommunityForumRows(db, channelId, forumRowOptions),
      ])
      readState = normalizeReadState(channelId, row)
      revision = rev
      boundarySeq = newAfterSeq ?? readState.lastReadSeq
      if (boundarySeq > readState.lastReadSeq) return newSnapshotExceedsError()
      page = fallbackPage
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

  const readStatePromise = withD1Retry(
    () => queries.communityReadState.getChannelReadStateSnapshot(db, { userId: viewerId, channelId }),
    { route: "community/messages:entry-read-state" },
  )
  const readWindow = (anchorId: string | undefined) =>
    readCommunityMessageWindow(db, {
      viewerId,
      target,
      window: { ...window, anchorId },
      contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      tag,
      readProfiles,
    })

  let readState: EntryReadState
  let revision: number
  let initial: ReturnType<typeof resolveInitialSelection>
  let result: Awaited<ReturnType<typeof readCommunityMessageWindow>>
  if (hasExplicitAnchor || preferTail) {
    initial = resolveInitialSelection(hasExplicitAnchor, preferTail, window.anchorId)
    const [snapshot, windowResult] = await Promise.all([readStatePromise, readWindow(initial.anchorId)])
    readState = normalizeReadState(channelId, snapshot.readState)
    revision = snapshot.revision
    result = windowResult
  } else {
    const snapshot = await readStatePromise
    readState = normalizeReadState(channelId, snapshot.readState)
    revision = snapshot.revision
    initial = resolveInitialSelection(false, false, window.anchorId, readState.lastReadMessageId)
    result = await readWindow(initial.anchorId)
  }

  return finalizeEntryMessageWindow(db, input, readProfiles, {
    readState,
    revision,
    anchorId: initial.anchorId,
    selection: initial.selection,
    result,
  })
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
  const profileReader = createCommunityResourceProfileReader(
    db,
    scopeForChannel(viewerId, channel),
  )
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

  let read: Extract<Awaited<ReturnType<typeof readEntryWindow>>, { ok: true }>
  let canSend: boolean
  let peer: Awaited<ReturnType<typeof readPeer>> | null
  let opener: Awaited<ReturnType<typeof readCommunityMessageResource>> | undefined
  let openerProfiles: CommunityResourceProfile[] = []
  let parent: ReturnType<typeof communityChannelResourceFromStorage> | undefined
  let threadPinnedAt: string | null | undefined
  let pinnedMessageIds: string[] | undefined

  const needsOpenerFetch = Boolean(!archivedPost && channel.parentChannelId && channel.parentMessageId)
  const needsThreadPin = channel.type === "thread" && Boolean(channel.serverId)
  const needsPinnedMessageIds = Boolean(channel.serverId && channel.type !== "forum")
  const isDirectDm = target.access.surface === "dm"
  const dmPeerId = target.access.surface === "dm"
    ? target.access.dm.otherUserId
    : target.target.kind === "thread"
      ? target.target.dmOtherUserId
      : undefined

  const resolveCanSendPromise = () =>
    canSendFromAccess !== undefined
      ? Promise.resolve(canSendFromAccess)
      : isDirectDm && dmPeerId
        ? queries.communityFriendship.areFriends(db, viewerId, dmPeerId)
        : target.access.surface === "channel" && target.access.channel.serverId
          ? canCommunicateInServerChannel(db, target.access.channel, viewerId)
          : Promise.resolve(true)
  const resolveParentPromise = () =>
    parentFromAccess !== undefined
      ? Promise.resolve(parentFromAccess)
      : channel.parentChannelId
        ? readParent(db, viewerId, channel.parentChannelId)
        : Promise.resolve(undefined)

  if (canEntryBatch) {
    const modeTag = tag ? { tag } : {}
    const mode =
      preferTail && !hasExplicitAnchor
        ? ({ kind: "tail", limit: window.pageSize + 1, ...modeTag } as const)
        : window.anchorId
          ? ({ kind: "anchor_id", anchorId: window.anchorId, pageSize: window.pageSize, ...modeTag } as const)
          : window.anchorSeq !== undefined
            ? ({ kind: "anchor_seq", anchorSeq: window.anchorSeq, pageSize: window.pageSize, ...modeTag } as const)
            : ({ kind: "read_pointer", pageSize: window.pageSize, ...modeTag } as const)

    let core: Awaited<ReturnType<typeof queries.communityBatchEntryReads.batchReadEntryCore>>
    ;[core, canSend, parent] = await Promise.all([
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
            ...(needsPinnedMessageIds ? { includePinnedMessageIds: true } : {}),
            ...(dmPeerId ? { peerUserId: dmPeerId } : {}),
          }),
        { route: "community/messages:entry-core" },
      ),
      resolveCanSendPromise(),
      resolveParentPromise(),
    ])

    threadPinnedAt = core.threadPinnedAt
    pinnedMessageIds = core.pinnedMessageIds
    if (dmPeerId) {
      if (core.peerProfile) profileReader.seed([core.peerProfile])
      peer = formatPeerProfile(viewerId, core.peerProfile ?? undefined)
    } else {
      peer = null
    }

    const readState = normalizeReadState(channelId, core.readState)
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
        && (target.prefetchedSeq === undefined
          || target.prefetchedSeq === 0
          || boundarySeq < target.prefetchedSeq)
        ? { newBoundary: { afterSeq: boundarySeq } }
        : {}),
    }

    const { anchorId, selection } = resolveInitialSelection(
      hasExplicitAnchor,
      preferTail,
      window.anchorId,
      readState.lastReadMessageId,
    )
    const hasPrefetchedAnchor =
      mode.kind === "anchor_id"
      || mode.kind === "anchor_seq"
      || (mode.kind === "read_pointer" && Boolean(anchorId) && core.readPointerAnchor !== undefined)
    const prefetchedAnchor =
      mode.kind === "read_pointer" ? (core.readPointerAnchor ?? null) : (core.anchorRow ?? null)
    const prefetchedAround =
      mode.kind === "read_pointer" ? core.readPointerAround : core.anchorAround
    const retryOpts: MessageWindowExtraOptions = {
      includeRefs: input.includeRefs,
      ...(core.tailRows !== undefined ? { prefetchedTailRows: core.tailRows } : {}),
      entryBatch,
    }
    const windowResult = await readCommunityMessageWindow(db, {
      viewerId,
      target,
      window: { ...window, anchorId },
      contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      tag,
      readProfiles,
      ...retryOpts,
      ...(hasPrefetchedAnchor ? { hasPrefetchedAnchor: true, prefetchedAnchor } : {}),
      ...(prefetchedAround ? { prefetchedAround } : {}),
    })
    const finalized = await finalizeEntryMessageWindow(db, input, readProfiles, {
      readState,
      revision: core.revision,
      anchorId,
      selection,
      result: windowResult,
      retryOpts,
    })
    if (!finalized.ok) return finalized
    read = finalized

    const openerResult = await loadOpenerWithProfiles(db, viewerId, openerRow, readProfiles, {
      prefetchedContext: {
        attachments: core.openerAttachments,
        reactionsByMessage: core.openerReactionsByMessage,
        replyRows: finalized.openerReplyRows ?? [],
      },
    })
    opener = openerResult?.opener
    openerProfiles = openerResult?.openerProfiles ?? []
  } else {
    const loadFallbackOpener = async () => {
      const openerRow = archivedPost
        ? archivedPost.opener
        : needsOpenerFetch
          ? (
              await withD1Retry(
                () =>
                  queries.communityMessage.getMessagesByIdsInScope(db, [channel.parentMessageId!], {
                    channelId: channel.parentChannelId!,
                  }),
                { route: "community/messages:entry-opener" },
              )
            )[0]
          : undefined
      return loadOpenerWithProfiles(db, viewerId, openerRow, readProfiles)
    }
    let fallbackRead: Awaited<ReturnType<typeof readEntryWindow>>
    let openerResult: Awaited<ReturnType<typeof loadFallbackOpener>>
    ;[fallbackRead, canSend, peer, openerResult, parent, threadPinnedAt, pinnedMessageIds] =
      await Promise.all([
        readEntryWindow(db, input, readProfiles),
        resolveCanSendPromise(),
        dmPeerId ? readPeer(viewerId, dmPeerId, readProfiles) : Promise.resolve(null),
        loadFallbackOpener(),
        resolveParentPromise(),
        needsThreadPin
          ? queries.communityThreadPin.getThreadPin(db, viewerId, channelId)
          : Promise.resolve(undefined),
        needsPinnedMessageIds && typeof queries.communityPin?.listPinnedMessageIds === "function"
          ? withD1Retry(
              () => queries.communityPin.listPinnedMessageIds(db, channelId),
              { route: "community/messages:entry-pins" },
            )
          : Promise.resolve(undefined),
      ])
    if (!fallbackRead.ok) return fallbackRead
    read = fallbackRead
    opener = openerResult?.opener
    openerProfiles = openerResult?.openerProfiles ?? []
  }
  if (archivedPost && opener) {
    opener.message.thread = {
      id: channel.id,
      name: channel.name,
      messageCount: channel.messageCount,
      creatorId: channel.creatorId,
      createdAt: channel.createdAt,
      archived: channel.archived,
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
  const pageRefs = "refs" in read.page ? read.page.refs : undefined
  let refs: Awaited<ReturnType<typeof resolveMessagePageRefs>> | undefined
  if (input.includeRefs) {
    const extraRefMessages = [
      ...(opener ? [opener.message, ...opener.relatedMessages] : []),
      ...("forumFeed" in read && read.forumFeed ? read.forumFeed.included.messages : []),
    ]
    refs = pageRefs
      ? await mergeIncrementalMessagePageRefs(db, viewerId, pageRefs, extraRefMessages)
      : await resolveMessagePageRefs(db, viewerId, [
          ...(read.page.messages as Array<{ content?: string | null }>),
          ...(read.page.relatedMessages ?? []),
          ...extraRefMessages,
        ])
  }
  const dmOwnedBotActive =
    channel.type === "dm" && peer?.kind === "bot" && peer.ownedByViewer === true
      ? queries.communityBot?.getBotOwnedBy
        ? Boolean((await queries.communityBot.getBotOwnedBy(db, peer.id, viewerId))?.isActive)
        : true
      : false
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
      ...(pinnedMessageIds !== undefined ? { pinnedMessageIds } : {}),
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
          && (channel.type === "text" || channel.type === "forum" || channel.type === "group_dm"
            || dmOwnedBotActive),
        ...(target.access.surface === "channel" && target.access.isPrivate !== undefined
          ? { isPrivate: target.access.isPrivate }
          : {}),
      },
    }),
  }
}
