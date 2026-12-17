import { canonicalCommunityUserImage, COMMUNITY_CONTRACT_VERSION, COMMUNITY_CONVERSATION_ANCHOR_MISSING, CommunityChannelResourceSchema, CommunityMessageThreadParticipantSchema, communityReadSchemas, DECISION_CARD_MESSAGE_TYPE, DEFAULT_MESSAGE_PAGE_SIZE, FORUM_ARCHIVE_TAG, MAX_MESSAGE_PAGE_SIZE, scopeForChannel, type CommunityContract, type CommunityMessagePosition, type CommunityMessageRefs, type CommunityMessageResource, type CommunityResourceProfile, type FriendApprovalPayload } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { resolveMessagePageRefs } from "./channel-ref-target"
import {
  loadApiMessageContext,
  mapMessageForApi,
  readCommunityMessageProfiles,
  readCommunityResourceProfiles,
  type ApiResourceProfileReader,
} from "./message-payload"
import type { ApiDoorTarget } from "./resolve-ref"

export interface ApiForumFeedCursor {
  parentChannelId: string
  createdAt: string
  id: string
  tag: string | null
}

export function encodeForumCreatedAtCursor(cursor: ApiForumFeedCursor): string {
  const ascii = encodeURIComponent(JSON.stringify(cursor))
  return btoa(ascii).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

export function parseForumCreatedAtCursor(
  raw: string | null,
  scope: { parentChannelId: string; tag: string | null },
): { createdAt: string; id: string } | null | undefined {
  if (!raw) return undefined
  try {
    const base64 = raw.replaceAll("-", "+").replaceAll("_", "/")
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")
    const value = JSON.parse(decodeURIComponent(atob(padded))) as Partial<ApiForumFeedCursor>
    if (
      value.parentChannelId !== scope.parentChannelId
      || value.tag !== scope.tag
      || typeof value.createdAt !== "string"
      || !Number.isFinite(Date.parse(value.createdAt))
      || new Date(value.createdAt).toISOString() !== value.createdAt
      || typeof value.id !== "string"
      || value.id.length === 0
    ) {
      return null
    }
    return { createdAt: value.createdAt, id: value.id }
  } catch {
    return null
  }
}

function parsePositiveSeqParam(raw: string | null | undefined): number | undefined {
  if (raw == null) return undefined
  const trimmed = raw.trim()
  if (!/^[1-9]\d*$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : undefined
}

function parseCursor(cursorParam: string | null): { createdAt: string; id: string } | undefined {
  if (!cursorParam) return undefined
  const [createdAt, id] = cursorParam.split("|")
  if (createdAt && id) return { createdAt, id }
  return undefined
}

export function parseCommunityMessageWindow(params: URLSearchParams) {
  const hasAnchorId = params.has("anchor") || params.has("anchorMessageId")
  const hasAnchorSeq = params.has("anchorSeq")
  const supplied = [
    params.has("cursor") ? "cursor" : null,
    params.has("since") ? "since" : null,
    hasAnchorId ? "anchor" : null,
    hasAnchorSeq ? "anchorSeq" : null,
  ].filter((key): key is string => key !== null)
  const window =
    params.get("window")
    ?? (hasAnchorId || hasAnchorSeq
      ? "around"
      : params.has("since")
        ? "after"
        : params.has("cursor")
          ? "before"
          : "tail")
  if (
    !["tail", "before", "after", "around"].includes(window)
    || supplied.length > 1
    || (params.has("since") && window !== "after")
  ) {
    throw new Error("invalid message window")
  }
  const rawCursor =
    window === "after" ? (params.get("cursor") ?? params.get("since")) : params.get("cursor")
  const anchor = params.get("anchorMessageId") ?? params.get("anchor")
  const rawAnchorSeq = params.get("anchorSeq")
  const anchorSeq = rawAnchorSeq !== null ? parsePositiveSeqParam(rawAnchorSeq) : undefined
  if (rawAnchorSeq !== null && anchorSeq === undefined) throw new Error("invalid anchorSeq")
  const hasValidAnchor = Boolean(anchor?.trim()) || anchorSeq !== undefined
  if (
    (window === "tail" && (rawCursor !== null || anchor !== null || rawAnchorSeq !== null))
    || (window === "around" && (rawCursor !== null || !hasValidAnchor))
    || ((window === "before" || window === "after")
      && (!rawCursor || anchor !== null || rawAnchorSeq !== null))
  ) {
    throw new Error("invalid message window inputs")
  }
  if (["before", "after", "around"].some((key) => params.has(key))) {
    throw new Error("seq windows require community contract v1")
  }
  const cursor = rawCursor ? parseCursor(rawCursor) : undefined
  if (
    rawCursor
    && (!cursor || rawCursor.split("|").length !== 2 || !Number.isFinite(Date.parse(cursor.createdAt)))
  ) {
    throw new Error("invalid message cursor")
  }
  const rawLimit = params.get("limit")
  const limit = rawLimit === null ? DEFAULT_MESSAGE_PAGE_SIZE : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGE_PAGE_SIZE) {
    throw new Error("invalid message limit")
  }
  return {
    anchorId: window === "around" && anchor?.trim() ? anchor.trim() : undefined,
    anchorSeq: window === "around" ? anchorSeq : undefined,
    since: window === "after" ? cursor : undefined,
    cursor: window === "before" ? cursor : undefined,
    pageSize: limit,
  }
}

function buildPaginatedResponse<T extends { createdAt: string; id: string }>(
  rows: T[],
  pageSize: number,
): { items: T[]; hasMore: boolean; cursor: string | undefined } {
  const hasMore = rows.length > pageSize
  const items = hasMore ? rows.slice(0, pageSize) : rows
  const cursor =
    hasMore && items.length > 0
      ? `${items[items.length - 1]!.createdAt}|${items[items.length - 1]!.id}`
      : undefined
  return { items, hasMore, cursor }
}

function buildAnchorResponse<T extends { createdAt: string; id: string }>(
  older: T[],
  newer: T[],
  opts: { hasMoreOlder: boolean; hasMoreNewer: boolean },
) {
  const olderAsc = [...older].reverse()
  const items = [...olderAsc, ...newer]
  const olderCursor =
    opts.hasMoreOlder && items.length > 0 ? `${items[0]!.createdAt}|${items[0]!.id}` : undefined
  const newerCursor =
    opts.hasMoreNewer && items.length > 0
      ? `${items[items.length - 1]!.createdAt}|${items[items.length - 1]!.id}`
      : undefined
  return {
    items,
    hasMoreOlder: opts.hasMoreOlder,
    hasMoreNewer: opts.hasMoreNewer,
    olderCursor,
    newerCursor,
  }
}

function buildSinceResponse<T extends { createdAt: string; id: string }>(
  rows: T[],
  pageSize: number,
) {
  const hasMoreNewer = rows.length > pageSize
  const items = hasMoreNewer ? rows.slice(0, pageSize) : rows
  const newerCursor =
    hasMoreNewer && items.length > 0
      ? `${items[items.length - 1]!.createdAt}|${items[items.length - 1]!.id}`
      : undefined
  const hasMoreOlder = items.length > 0
  const olderCursor = hasMoreOlder ? `${items[0]!.createdAt}|${items[0]!.id}` : undefined
  return { items, hasMoreNewer, newerCursor, hasMoreOlder, olderCursor }
}

export interface ApiMessagePage {
  messages: unknown[]
  relatedMessages?: CommunityMessageResource[]
  profiles: CommunityResourceProfile[]
  refs?: CommunityMessageRefs
  latestSeq: number
  hasMore?: boolean
  cursor?: string
  hasMoreOlder?: boolean
  hasMoreNewer?: boolean
  olderCursor?: string
  newerCursor?: string
  surfaceReceipt?: {
    channelId: string
    surfaceKind: "channel" | "thread" | "dm" | "group_dm" | "forum" | "work_thread"
  }
}

export function communityMessagesReadFromPage(
  channelId: string,
  page: ApiMessagePage,
  contract: CommunityContract = COMMUNITY_CONTRACT_VERSION,
) {
  const hasMoreOlder = page.hasMoreOlder ?? page.hasMore ?? false
  const hasMoreNewer = page.hasMoreNewer ?? false
  const olderCursor = page.olderCursor ?? page.cursor ?? null
  const newerCursor = page.newerCursor ?? null
  return communityReadSchemas(contract).messages.parse({
    contractVersion: contract,
    channelId,
    messages: page.messages,
    relatedMessages: page.relatedMessages ?? [],
    profiles: page.profiles,
    ...(page.refs ? { refs: page.refs } : {}),
    ...(page.surfaceReceipt ? { surfaceReceipt: page.surfaceReceipt } : {}),
    page: {
      hasMoreOlder,
      hasMoreNewer,
      olderCursor,
      newerCursor,
      latestSeq: page.latestSeq,
    },
  })
}

interface ApiEnrichMessageScope {
  channelId: string
  serverId?: string | null
  channelType?: string | null
  isDm?: boolean
  isWorkThread?: boolean
  isForum?: boolean
  contract?: CommunityContract
}

interface ApiEnrichEntryOptions {
  extraInitialProfileIds?: readonly string[]
  cachedProfileIds?: ReadonlySet<string>
  seedProfiles?: (profiles: readonly CommunityResourceProfile[]) => void
  openerReplyTo?: { parentChannelId: string; replyToId: string }
  newBoundary?: { afterSeq: number; isWorkThread: boolean }
}

async function enrichMessages(
  db: Database,
  userId: string,
  scope: ApiEnrichMessageScope,
  items: Array<Parameters<typeof mapMessageForApi>[0] & { channelId: string }>,
  readProfiles?: ApiResourceProfileReader,
  entryOptions?: ApiEnrichEntryOptions,
): Promise<{
  messages: CommunityMessageResource[]
  profiles: CommunityResourceProfile[]
  relatedMessages: CommunityMessageResource[]
  latestSeq: number
  openerReplyRows?: Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>>
  newBoundaryTarget?: CommunityMessagePosition | null
  hasBatchedNewBoundaryTarget?: boolean
}> {
  const isDm = scope.isDm === true
  const isWorkThread = scope.isWorkThread === true
  const hydrateApprovalCards = isDm || isWorkThread
  const messageIds = items.map((m) => m.id)
  const approvalMessageIds = isDm
    ? items.filter((message) => Boolean(message.friendshipId)).map((message) => message.id)
    : []
  const creationMessageIds = items
    .filter((message) => message.type === "bot_creation_request")
    .map((message) => message.id)
  const serverSetupMessageIds = items
    .filter((message) => message.type === "server_setup_request")
    .map((message) => message.id)
  const botTriggerMessageIds = items
    .filter((message) => message.type === "bot_trigger_request")
    .map((message) => message.id)
  const questionMessageIds = items
    .filter((message) => message.type === DECISION_CARD_MESSAGE_TYPE)
    .map((message) => message.id)
  const replyToIds = items.flatMap((row) => (row.replyToId ? [row.replyToId] : []))

  const canEntryBatch =
    Boolean(entryOptions)
    && typeof db.batch === "function"
    && typeof queries.communityBatchEntryReads?.batchEnrichEntryMessages === "function"
  const canBatch =
    typeof db.batch === "function"
    && typeof queries.communityBatchReads?.batchEnrichChannelMessages === "function"
  const cachedProfileIds = entryOptions?.cachedProfileIds
  const rawInitialProfileIds = !readProfiles || entryOptions?.seedProfiles
    ? [
        ...new Set([
          ...items.map((m) => m.authorId),
          ...(entryOptions?.extraInitialProfileIds ?? []),
        ]),
      ]
    : []
  const initialProfileIds = cachedProfileIds
    ? rawInitialProfileIds.filter((id) => !cachedProfileIds.has(id))
    : rawInitialProfileIds

  let contextForChannel: Awaited<ReturnType<typeof loadApiMessageContext>>
  let childChannels: Awaited<
    ReturnType<typeof queries.communityChannel.listChildChannelsByParentMessageIds>
  >
  let latestSeq: number
  let initialProfiles: CommunityResourceProfile[] = []
  let openerReplyRows:
    | Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>>
    | undefined
  let newBoundaryTarget: CommunityMessagePosition | null | undefined
  let hasBatchedNewBoundaryTarget = false
  let approvalByMessageId: Awaited<
    ReturnType<typeof queries.communityFriendship.hydrateApprovalsForDmMessages>
  >
  let botCreationByMessageId: Awaited<
    ReturnType<typeof queries.communityBotCreation.hydrateCreationRequestsForDmMessages>
  >
  let serverSetupByMessageId: Awaited<
    ReturnType<typeof queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages>
  >
  let botTriggerByMessageId: Awaited<
    ReturnType<typeof queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages>
  >
  let respondedUserIdsByMessageId: Map<string, string[]>
  let dismissedQuestionMessageIds:
    | Awaited<ReturnType<typeof queries.communityInbox.listDismissedQuestionMessageIdsForUser>>
    | undefined

  const forumTagsPromise =
    scope.isForum && messageIds.length > 0
      ? queries.communityMessageTag.listTagsForMessages(db, messageIds)
      : Promise.resolve([])

  if (canEntryBatch || canBatch) {
    const [
      batched,
      approvalMap,
      botCreationMap,
      serverSetupMap,
      botTriggerMap,
      respondedMap,
      dismissedSet,
    ] = await Promise.all([
      canEntryBatch
        ? withD1Retry(
            () =>
              queries.communityBatchEntryReads.batchEnrichEntryMessages(db, {
                channelId: scope.channelId,
                viewerId: userId,
                messageIds,
                replyToIds,
                includeChildChannels: !isDm && !isWorkThread,
                childChannelType: scope.isForum ? "thread" : null,
                initialProfileIds,
                serverId: scope.serverId ?? null,
                channelType: scope.channelType ?? null,
                ...(entryOptions?.openerReplyTo ? { openerReplyTo: entryOptions.openerReplyTo } : {}),
                ...(entryOptions?.newBoundary ? { newBoundary: entryOptions.newBoundary } : {}),
              }),
            { route: "community/messages:batch-enrich" },
          )
        : withD1Retry(
            () =>
              queries.communityBatchReads.batchEnrichChannelMessages(db, {
                channelId: scope.channelId,
                viewerId: userId,
                messageIds,
                replyToIds,
                includeChildChannels: !isDm && !isWorkThread,
                childChannelType: scope.isForum ? "thread" : null,
                initialProfileIds,
                serverId: scope.serverId ?? null,
                channelType: scope.channelType ?? null,
              }),
            { route: "community/messages:batch-enrich" },
          ),
      approvalMessageIds.length > 0
        ? queries.communityFriendship.hydrateApprovalsForDmMessages(db, approvalMessageIds, userId)
        : Promise.resolve(new Map()),
      hydrateApprovalCards && creationMessageIds.length > 0
        ? queries.communityBotCreation.hydrateCreationRequestsForDmMessages(
            db,
            creationMessageIds,
            userId,
          )
        : Promise.resolve(new Map()),
      hydrateApprovalCards && serverSetupMessageIds.length > 0
        ? queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages(
            db,
            serverSetupMessageIds,
            userId,
          )
        : Promise.resolve(new Map()),
      isDm && botTriggerMessageIds.length > 0
        ? queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages(
            db,
            botTriggerMessageIds,
            userId,
          )
        : Promise.resolve(new Map()),
      questionMessageIds.length > 0
        ? queries.communityMessage
            .listReplierUserIdsByReplyTargets(db, scope.channelId, questionMessageIds)
            .then((found) => {
              const complete = new Map<string, string[]>()
              for (const id of questionMessageIds) complete.set(id, found.get(id) ?? [])
              return complete
            })
        : Promise.resolve(new Map<string, string[]>()),
      questionMessageIds.length > 0
        ? queries.communityInbox.listDismissedQuestionMessageIdsForUser(
            db,
            userId,
            questionMessageIds,
          )
        : Promise.resolve(undefined),
    ])
    childChannels = batched.childChannels
    latestSeq = batched.latestSeq
    initialProfiles = batched.initialProfiles
    if (canEntryBatch) {
      const entryBatched = batched as Awaited<
        ReturnType<typeof queries.communityBatchEntryReads.batchEnrichEntryMessages>
      >
      openerReplyRows = entryBatched.openerReplyRows
      if (entryOptions?.newBoundary) {
        newBoundaryTarget = entryBatched.newBoundaryTarget
        hasBatchedNewBoundaryTarget = true
      }
    }
    if (entryOptions?.seedProfiles && initialProfiles.length > 0) {
      entryOptions.seedProfiles(initialProfiles)
    }
    approvalByMessageId = approvalMap
    botCreationByMessageId = botCreationMap
    serverSetupByMessageId = serverSetupMap
    botTriggerByMessageId = botTriggerMap
    respondedUserIdsByMessageId = respondedMap
    dismissedQuestionMessageIds = dismissedSet
    contextForChannel = await loadApiMessageContext(
      db,
      userId,
      messageIds,
      () => Promise.resolve(batched.replyRows),
      {
        skipEmpty: true,
        prefetchedContext: {
          attachments: batched.attachments,
          reactionsByMessage: batched.reactionsByMessage,
          replyRows: batched.replyRows,
        },
      },
    )
  } else {
    ;[
      contextForChannel,
      childChannels,
      latestSeq,
      approvalByMessageId,
      botCreationByMessageId,
      serverSetupByMessageId,
      botTriggerByMessageId,
      respondedUserIdsByMessageId,
      dismissedQuestionMessageIds,
    ] = await Promise.all([
      loadApiMessageContext(
        db,
        userId,
        messageIds,
        () =>
          replyToIds.length > 0
            ? withD1Retry(
                () =>
                  queries.communityMessage.getMessagesByIdsInScope(db, replyToIds, {
                    channelId: scope.channelId,
                  }),
                { route: "community/messages:reply-enrichment" },
              )
            : Promise.resolve([]),
        { skipEmpty: true },
      ),
      !isDm && !isWorkThread
        ? scope.isForum
          ? queries.communityChannel.listChildChannelsByParentMessageIds(
              db,
              scope.channelId,
              messageIds,
            )
          : queries.communityChannel.listChildChannelsByParentMessageIds(
              db,
              scope.channelId,
              messageIds,
              null,
            )
        : Promise.resolve([]),
      queries.communityMessage.getLatestMessageSeq(db, { channelId: scope.channelId }),
      approvalMessageIds.length > 0
        ? queries.communityFriendship.hydrateApprovalsForDmMessages(db, approvalMessageIds, userId)
        : Promise.resolve(new Map()),
      hydrateApprovalCards && creationMessageIds.length > 0
        ? queries.communityBotCreation.hydrateCreationRequestsForDmMessages(
            db,
            creationMessageIds,
            userId,
          )
        : Promise.resolve(new Map()),
      hydrateApprovalCards && serverSetupMessageIds.length > 0
        ? queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages(
            db,
            serverSetupMessageIds,
            userId,
          )
        : Promise.resolve(new Map()),
      isDm && botTriggerMessageIds.length > 0
        ? queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages(
            db,
            botTriggerMessageIds,
            userId,
          )
        : Promise.resolve(new Map()),
      questionMessageIds.length > 0
        ? queries.communityMessage
            .listReplierUserIdsByReplyTargets(db, scope.channelId, questionMessageIds)
            .then((found) => {
              const complete = new Map<string, string[]>()
              for (const id of questionMessageIds) complete.set(id, found.get(id) ?? [])
              return complete
            })
        : Promise.resolve(new Map<string, string[]>()),
      questionMessageIds.length > 0
        ? queries.communityInbox.listDismissedQuestionMessageIdsForUser(
            db,
            userId,
            questionMessageIds,
          )
        : Promise.resolve(undefined),
    ])
  }

  const context = contextForChannel(scope.channelId)
  const threadIds = childChannels.map((channel) => channel.id)
  const [forumTags, forumFirstMessages, forumParticipants] =
    scope.isForum && messageIds.length > 0
      ? await Promise.all([
          forumTagsPromise,
          threadIds.length > 0
            ? queries.communityMessage.getFirstMessageResourcesByChannelIds(db, threadIds)
            : Promise.resolve([]),
          threadIds.length > 0
            ? queries.communityThread.listParticipantsForChannels(db, threadIds, 5)
            : Promise.resolve([]),
        ])
      : [[], [], []]
  const tagsByMessage = new Map<string, string[]>()
  for (const row of forumTags) {
    tagsByMessage.set(row.messageId, [...(tagsByMessage.get(row.messageId) ?? []), row.tag])
  }
  const firstByChannel = new Map(forumFirstMessages.map((message) => [message.channelId, message]))
  const participantsByChannel = new Map<
    string,
    NonNullable<NonNullable<CommunityMessageResource["thread"]>["participants"]>
  >()
  const participantCountByChannel = new Map<string, number>()
  for (const row of forumParticipants) {
    participantCountByChannel.set(
      row.channelId,
      "participantCount" in row ? Number(row.participantCount) : 0,
    )
    participantsByChannel.set(row.channelId, [
      ...(participantsByChannel.get(row.channelId) ?? []),
      {
        id: row.userId,
        name: CommunityMessageThreadParticipantSchema.shape.name.parse(row.userName),
        avatar: canonicalCommunityUserImage(row.userId, row.userImage, row.userAvatarVersion),
        avatarVersion: row.userAvatarVersion,
      },
    ])
  }

  const threadByMessageId = new Map(
    childChannels
      .filter((c) => c.parentMessageId)
      .map((c) => {
        const first = firstByChannel.get(c.id)
        const rawTags = scope.isForum ? (tagsByMessage.get(c.parentMessageId!) ?? []) : []
        const forumTagsWithArchive =
          c.archived === 1 && !rawTags.includes(FORUM_ARCHIVE_TAG)
            ? [...rawTags, FORUM_ARCHIVE_TAG]
            : rawTags
        return [
          c.parentMessageId!,
          {
            id: c.id,
            name: c.name,
            messageCount: CommunityChannelResourceSchema.shape.messageCount.parse(c.messageCount),
            lastReplyAt: c.lastMessageAt,
            ...(scope.isForum
              ? {
                  tags: forumTagsWithArchive,
                  firstMessageId: first?.id ?? null,
                  participants: participantsByChannel.get(c.id) ?? [],
                  participantCount: participantCountByChannel.get(c.id) ?? 0,
                }
              : {}),
          },
        ] as const
      }),
  )

  const messages = items.map((r) =>
    mapMessageForApi(
      r,
      {
        ...context,
        threadByMessageId,
        botCreationByMessageId,
        serverSetupByMessageId,
        botTriggerByMessageId,
        respondedUserIdsByMessageId,
        dismissedQuestionMessageIds,
        approvalByMessageId: approvalByMessageId as Map<string, FriendApprovalPayload>,
      },
      scope.contract,
      scope.channelId,
    ),
  )
  const relatedMessages = context.relatedMessages ?? []
  let profiles: CommunityResourceProfile[]
  const profileScope = scopeForChannel(userId, {
    serverId: scope.serverId ?? null,
    type: scope.channelType ?? null,
  })
  if ((canEntryBatch || canBatch) && !readProfiles) {
    const initialById = new Map(initialProfiles.map((profile) => [profile.id, profile]))
    profiles = await readCommunityMessageProfiles(
      db,
      [...messages, ...relatedMessages],
      async (requiredIds) => {
        const missingIds = requiredIds.filter((id) => !initialById.has(id))
        const extraProfiles =
          missingIds.length > 0
            ? await readCommunityResourceProfiles(db, missingIds, profileScope)
            : []
        const merged = new Map(initialById)
        for (const profile of extraProfiles) merged.set(profile.id, profile)
        return requiredIds
          .map((id) => merged.get(id))
          .filter((profile): profile is CommunityResourceProfile => profile !== undefined)
      },
    )
  } else {
    profiles = await readCommunityMessageProfiles(
      db,
      [...messages, ...relatedMessages],
      readProfiles ?? profileScope,
    )
  }
  return {
    messages,
    relatedMessages,
    profiles,
    latestSeq,
    ...(openerReplyRows !== undefined ? { openerReplyRows } : {}),
    ...(hasBatchedNewBoundaryTarget ? { newBoundaryTarget, hasBatchedNewBoundaryTarget } : {}),
  }
}

export async function readCommunityMessageWindow(
  db: Database,
  input: {
    viewerId: string
    target: ApiDoorTarget
    window: ReturnType<typeof parseCommunityMessageWindow>
    contract: CommunityContract
    tag?: string
    includeRefs?: boolean
    readProfiles?: ApiResourceProfileReader
    prefetchedTailRows?: Awaited<ReturnType<typeof queries.communityMessage.listMessages>>
    prefetchedAnchor?: { id: string; createdAt: string } | null
    hasPrefetchedAnchor?: boolean
    entryBatch?: ApiEnrichEntryOptions
  },
): Promise<
  | {
      ok: true
      page: ApiMessagePage
      resolvedAnchorId?: string
      openerReplyRows?: Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>>
      newBoundaryTarget?: CommunityMessagePosition | null
      hasBatchedNewBoundaryTarget?: boolean
    }
  | { ok: false; status: 404; error: string; details: string[] }
> {
  const {
    viewerId,
    target,
    window: { anchorId, anchorSeq, since, cursor, pageSize },
    contract,
    tag,
    includeRefs,
  } = input
  const channelId = target.target.channelId
  const scope = {
    channelId,
    serverId: target.access?.channel?.serverId ?? null,
    channelType: target.access?.channel?.type ?? target.target.kind,
    isDm: target.isDm,
    isWorkThread: target.target.kind === "work_thread",
    isForum: target.target.kind === "forum",
    contract,
  }
  const surfaceReceipt = { channelId, surfaceKind: target.target.kind }

  if (anchorId || anchorSeq !== undefined) {
    const anchor = input.hasPrefetchedAnchor
      ? input.prefetchedAnchor
      : anchorId
        ? await queries.communityMessage.getMessageInScope(db, anchorId, { channelId })
        : await queries.communityMessage.getMessageByChannelAndSeq(db, { channelId }, anchorSeq!)
    if (!anchor) {
      return {
        ok: false,
        status: 404,
        error: "anchor not found",
        details: [COMMUNITY_CONVERSATION_ANCHOR_MISSING],
      }
    }
    const around = await queries.communityMessage.listMessagesAround(db, {
      channelId,
      anchor: { createdAt: anchor.createdAt, id: anchor.id },
      limit: pageSize,
      tag,
    })
    const { items, ...page } = buildAnchorResponse(around.older, around.newer, {
      hasMoreOlder: around.hasMoreOlder,
      hasMoreNewer: around.hasMoreNewer,
    })
    const {
      openerReplyRows,
      newBoundaryTarget,
      hasBatchedNewBoundaryTarget,
      ...enriched
    } = await enrichMessages(db, viewerId, scope, items, input.readProfiles, input.entryBatch)
    const refs = includeRefs
      ? await resolveMessagePageRefs(db, viewerId, [
          ...enriched.messages,
          ...(enriched.relatedMessages ?? []),
        ])
      : undefined
    return {
      ok: true,
      page: { ...page, ...enriched, ...(refs ? { refs } : {}), surfaceReceipt },
      resolvedAnchorId: anchor.id,
      ...(openerReplyRows !== undefined ? { openerReplyRows } : {}),
      ...(hasBatchedNewBoundaryTarget ? { newBoundaryTarget, hasBatchedNewBoundaryTarget } : {}),
    }
  }

  if (since) {
    const rows = await queries.communityMessage.listMessagesSince(db, {
      channelId,
      since,
      limit: pageSize,
      tag,
    })
    const { items, ...page } = buildSinceResponse(rows, pageSize)
    const {
      openerReplyRows,
      newBoundaryTarget,
      hasBatchedNewBoundaryTarget,
      ...enriched
    } = await enrichMessages(db, viewerId, scope, items, input.readProfiles, input.entryBatch)
    const refs = includeRefs
      ? await resolveMessagePageRefs(db, viewerId, [
          ...enriched.messages,
          ...(enriched.relatedMessages ?? []),
        ])
      : undefined
    return {
      ok: true,
      page: { ...page, ...enriched, ...(refs ? { refs } : {}), surfaceReceipt },
      ...(openerReplyRows !== undefined ? { openerReplyRows } : {}),
      ...(hasBatchedNewBoundaryTarget ? { newBoundaryTarget, hasBatchedNewBoundaryTarget } : {}),
    }
  }

  const rows =
    input.prefetchedTailRows
    ?? (await queries.communityMessage.listMessages(db, {
      channelId,
      cursor,
      limit: pageSize + 1,
      tag,
    }))
  const { items, hasMore, cursor: nextCursor } = buildPaginatedResponse(rows, pageSize)
  const {
    openerReplyRows,
    newBoundaryTarget,
    hasBatchedNewBoundaryTarget,
    ...enriched
  } = await enrichMessages(
    db,
    viewerId,
    scope,
    items.slice().reverse(),
    input.readProfiles,
    input.entryBatch,
  )
  const refs = includeRefs
    ? await resolveMessagePageRefs(db, viewerId, [
        ...enriched.messages,
        ...(enriched.relatedMessages ?? []),
      ])
    : undefined
  return {
    ok: true,
    page: { ...enriched, ...(refs ? { refs } : {}), hasMore, cursor: nextCursor, surfaceReceipt },
    ...(openerReplyRows !== undefined ? { openerReplyRows } : {}),
    ...(hasBatchedNewBoundaryTarget ? { newBoundaryTarget, hasBatchedNewBoundaryTarget } : {}),
  }
}
