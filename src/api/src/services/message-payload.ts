import {
  attachDecisionCardResponders,
  attachDecisionCardViewerDismissed,
  BUSINESS_SCHEMA_VERSION,
  canonicalCommunityUserImage,
  communityMessageProfileIds,
  CommunityMessageResourceSchema,
  CommunityMessageResourcesSchema,
  DECISION_CARD_MESSAGE_TYPE,
  stripAllPiiFlagsFromAttachment,
  type ActorVisibilityScope,
  type BotCreationPayload,
  type BotTriggerRequestPayload,
  type CommunityContract,
  type CommunityMessageAttachment,
  type CommunityMessageResource,
  type CommunityResourceProfile,
  type FriendApprovalPayload,
  type MentionType,
  type ServerSetupPayload,
} from "@alook/shared"
import { queries, type Database, type MessageAuthorRole } from "@alook/shared/db"
import { OWNER_MESSAGE_AUTH_EMBED_KIND, type OwnerMessageAuthInput } from "@alook/shared/owner-auth"
import { groupAttachments, groupReactions, projectMessageWireType } from "./member-dto"

export type ApiReactionSummary = NonNullable<CommunityMessageResource["reactions"]>[number]

export type ApiMessagePayloadRow = Pick<
  Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInScope>>[number],
  | "id"
  | "authorId"
  | "authorName"
  | "authorImage"
  | "authorAvatarVersion"
  | "mentionType"
  | "replyToId"
  | "seq"
  | "createdAt"
> & {
  content: string | null
  type: string | null
  embeds: unknown
  authorRole?: MessageAuthorRole | null
  authorOwnerUserId?: string | null
  authorIsBot?: boolean | null
  clientNonce?: string | null
  friendshipId?: string | null
  deletedAt?: string | null
}

type ReplyIdentity = Pick<ApiMessagePayloadRow, "id" | "authorId" | "authorName" | "deletedAt">
type ReplyPreview = NonNullable<CommunityMessageResource["replyTo"]>
type ThreadPreview = NonNullable<CommunityMessageResource["thread"]>

export interface ApiHydratedMessageContext {
  viewerId: string
  relatedMessages?: CommunityMessageResource[]
  replyMap: ReadonlyMap<string, ReplyIdentity>
  attachmentsByMessage: Record<string, CommunityMessageAttachment[] | undefined>
  attachmentOwnerById?: ReadonlyMap<string, string | null>
  reactionsByMessage: Record<string, ApiReactionSummary[] | undefined>
  threadByMessageId?: Map<string, ThreadPreview>
  approvalByMessageId?: Map<string, FriendApprovalPayload>
  botCreationByMessageId?: Map<string, BotCreationPayload>
  serverSetupByMessageId?: Map<string, ServerSetupPayload>
  botTriggerByMessageId?: Map<string, BotTriggerRequestPayload>
  respondedUserIdsByMessageId?: ReadonlyMap<string, readonly string[]>
  dismissedQuestionMessageIds?: ReadonlySet<string>
  prefetchedProfiles?: CommunityResourceProfile[]
}

export interface ApiWsMessageContext {
  replyMap: ReadonlyMap<string, ReplyIdentity>
  resourceAttachments: CommunityMessageAttachment[]
  clientNonce?: string
  botCreation?: BotCreationPayload
  serverSetup?: ServerSetupPayload
  botTrigger?: BotTriggerRequestPayload
}

type MessageAttachmentRow = Parameters<typeof groupAttachments>[0][number] & {
  uploaderOwnerUserId?: string | null
}

export type ApiMessageReplyRow = Omit<
  Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>>[number],
  "authorIsBot" | "authorRole"
> & { authorIsBot?: boolean; authorRole?: MessageAuthorRole | null }

export interface ApiPrefetchedMessageContext {
  attachments: MessageAttachmentRow[]
  reactionsByMessage: Record<string, ApiReactionSummary[] | undefined>
  replyRows: ApiMessageReplyRow[]
  includesReplyMedia?: boolean
  respondedUserIdsByMessageId?: ReadonlyMap<string, readonly string[]>
  dismissedQuestionMessageIds?: ReadonlySet<string>
}

export interface ApiMessageContextOptions {
  skipEmpty?: boolean
  skipRootAttachments?: boolean
  rootReactions?: boolean
  rootMessages?: readonly (Pick<ApiMessagePayloadRow, "id" | "type" | "friendshipId"> & {
    channelId?: string
  })[]
  prefetchedContext?: ApiPrefetchedMessageContext
  replyTarget?: { replyIds: readonly string[]; channelIds: readonly string[] }
  includeReplyMedia?: boolean
  includeReplyAuthorProfiles?: boolean
  authorProfileIds?: readonly string[]
  serverId?: string | null
  channelType?: string | null
  profileScope?: ActorVisibilityScope
}

export type ApiResourceProfileReader = (
  userIds: readonly string[],
) => Promise<CommunityResourceProfile[]>

export function readCommunityResourceProfiles(
  db: Database,
  userIds: readonly string[],
  scope: ActorVisibilityScope,
) {
  return queries.communityUserProfile.getResourceProfiles(db, userIds, scope)
}

function resolveReply(
  row: ApiMessagePayloadRow,
  replyMap: ReadonlyMap<string, ReplyIdentity>,
): ReplyPreview | undefined {
  if (!row.replyToId) return undefined
  const target = replyMap.get(row.replyToId)
  if (!target || target.deletedAt) {
    return { id: row.replyToId, authorName: "Deleted user", deleted: true }
  }
  return {
    id: target.id,
    authorId: target.authorId,
    authorName: target.authorName,
  }
}

function coreFields(row: ApiMessagePayloadRow, replyMap: ReadonlyMap<string, ReplyIdentity>) {
  return {
    ...projectMessageWireType(row.type),
    replyTo: resolveReply(row, replyMap),
    id: row.id,
    authorId: row.authorId,
    authorName: row.authorName,
    authorAvatar: canonicalCommunityUserImage(row.authorId, row.authorImage, row.authorAvatarVersion),
    authorAvatarVersion: row.authorAvatarVersion,
    content: row.content ?? "",
    seq: row.seq,
    createdAt: row.createdAt,
    ...(row.deletedAt ? { deletedAt: row.deletedAt } : {}),
    mentionType: (row.mentionType ?? null) as MentionType | null,
    replyToId: row.replyToId,
  }
}

type CardSidecarRow = Pick<ApiMessagePayloadRow, "id" | "type" | "friendshipId"> & {
  channelId?: string
}

export interface HydratedMessageCardSidecars {
  approvalByMessageId: Map<string, FriendApprovalPayload>
  botCreationByMessageId: Map<string, BotCreationPayload>
  serverSetupByMessageId: Map<string, ServerSetupPayload>
  botTriggerByMessageId: Map<string, BotTriggerRequestPayload>
  respondedUserIdsByMessageId: ReadonlyMap<string, readonly string[]>
  dismissedQuestionMessageIds: ReadonlySet<string> | undefined
}

async function hydrateIfAny<V>(
  ids: string[],
  load: (ids: string[]) => Promise<Map<string, V>>,
): Promise<Map<string, V>> {
  return ids.length > 0 ? load(ids) : new Map<string, V>()
}

export async function hydrateMessageCardSidecars(
  db: Database,
  userId: string,
  rows: readonly CardSidecarRow[],
  options: {
    includeApprovals?: boolean
    includeApprovalCards?: boolean
    singleChannelId?: string
    prefetchedResponders?: ReadonlyMap<string, readonly string[]>
    prefetchedDismissed?: ReadonlySet<string>
  } = {},
): Promise<HydratedMessageCardSidecars> {
  const includeApprovals = options.includeApprovals ?? true
  const includeApprovalCards = options.includeApprovalCards ?? true
  const idsFor = (enabled: boolean, match: (row: CardSidecarRow) => unknown) =>
    enabled ? rows.filter(match).map((row) => row.id) : []
  const prefetchedResponders = options.prefetchedResponders
  const prefetchedDismissed = options.prefetchedDismissed
  const missingQuestionRows = rows.filter(
    (row) => row.type === DECISION_CARD_MESSAGE_TYPE && !prefetchedResponders?.has(row.id),
  )
  const missingQuestionIds = missingQuestionRows.map((row) => row.id)

  const [
    approvalByMessageId,
    botCreationByMessageId,
    serverSetupByMessageId,
    botTriggerByMessageId,
    fetchedRespondedByMessageId,
    fetchedDismissedQuestionIds,
  ] = await Promise.all([
    hydrateIfAny(idsFor(includeApprovals, (r) => r.friendshipId), (ids) =>
      queries.communityFriendship.hydrateApprovalsForDmMessages(db, ids, userId) as Promise<
        Map<string, FriendApprovalPayload>
      >,
    ),
    hydrateIfAny(idsFor(includeApprovalCards, (r) => r.type === "bot_creation_request"), (ids) =>
      queries.communityBotCreation.hydrateCreationRequestsForDmMessages(db, ids, userId),
    ),
    hydrateIfAny(idsFor(includeApprovalCards, (r) => r.type === "server_setup_request"), (ids) =>
      queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages(db, ids, userId),
    ),
    hydrateIfAny(idsFor(includeApprovalCards, (r) => r.type === "bot_trigger_request"), (ids) =>
      queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages(db, ids, userId),
    ),
    hydrateIfAny(missingQuestionIds, async (ids) => {
      if (options.singleChannelId !== undefined) {
        const found = await queries.communityMessage.listReplierUserIdsByReplyTargets(
          db,
          options.singleChannelId,
          ids,
        )
        return new Map(ids.map((id) => [id, found.get(id) ?? []]))
      }
      const byChannel = new Map<string, string[]>()
      for (const row of missingQuestionRows) {
        if (!row.channelId) continue
        const list = byChannel.get(row.channelId) ?? []
        list.push(row.id)
        byChannel.set(row.channelId, list)
      }
      if (byChannel.size === 0) return new Map()
      const found = await queries.communityMessage.listReplierUserIdsByReplyTargets(db, byChannel)
      const merged = new Map<string, string[]>()
      for (const questionIds of byChannel.values()) {
        for (const id of questionIds) merged.set(id, found.get(id) ?? [])
      }
      return merged
    }),
    missingQuestionIds.length > 0
      ? queries.communityInbox.listDismissedQuestionMessageIdsForUser(db, userId, missingQuestionIds)
      : Promise.resolve(undefined),
  ])

  return {
    approvalByMessageId,
    botCreationByMessageId,
    serverSetupByMessageId,
    botTriggerByMessageId,
    respondedUserIdsByMessageId: prefetchedResponders
      ? missingQuestionIds.length > 0
        ? new Map([...prefetchedResponders, ...fetchedRespondedByMessageId])
        : prefetchedResponders
      : fetchedRespondedByMessageId,
    dismissedQuestionMessageIds: prefetchedDismissed
      ? fetchedDismissedQuestionIds
        ? new Set([...prefetchedDismissed, ...fetchedDismissedQuestionIds])
        : prefetchedDismissed
      : fetchedDismissedQuestionIds,
  }
}

async function loadReactionsByMessage(
  db: Database,
  messageIds: string[],
  userId: string,
): Promise<Record<string, ApiReactionSummary[] | undefined>> {
  if (messageIds.length === 0) return {}
  if (typeof queries.communityReaction.summarizeReactionsByMessageIds === "function") {
    return queries.communityReaction.summarizeReactionsByMessageIds(db, messageIds, userId)
  }
  const rows = await queries.communityReaction.listReactionsByMessageIds(db, messageIds)
  return groupReactions(rows, userId)
}

function mapMessageResource(
  row: ApiMessagePayloadRow,
  ctx: Omit<ApiHydratedMessageContext, "viewerId">,
  channelId: string | undefined,
  clientNonce: string | null,
) {
  const checkedResponders =
    row.type === DECISION_CARD_MESSAGE_TYPE && ctx.respondedUserIdsByMessageId?.has(row.id)
      ? (ctx.respondedUserIdsByMessageId.get(row.id) ?? []).filter((uid) => uid !== row.authorId)
      : undefined
  const checkedDismissed =
    row.type === DECISION_CARD_MESSAGE_TYPE && ctx.dismissedQuestionMessageIds !== undefined
      ? ctx.dismissedQuestionMessageIds.has(row.id)
      : undefined
  let embeds: unknown[] | undefined = Array.isArray(row.embeds)
    ? stripViewerHiddenEmbeds(row.embeds, true)
    : undefined
  if (embeds !== undefined && checkedResponders !== undefined) {
    embeds = attachDecisionCardResponders(embeds, checkedResponders)
  }
  if (embeds !== undefined && checkedDismissed !== undefined) {
    embeds = attachDecisionCardViewerDismissed(embeds, checkedDismissed)
  }
  const rawBotTrigger = ctx.botTriggerByMessageId?.get(row.id)
  const isV26BotTrigger = rawBotTrigger !== undefined && rawBotTrigger.category !== "email"
  if (rawBotTrigger && !isV26BotTrigger) {
    embeds = [...(embeds ?? []), { kind: "bot_trigger_request", payload: rawBotTrigger }]
  }
  const attachments = (ctx.attachmentsByMessage[row.id] ?? []).map(stripAllPiiFlagsFromAttachment)
  return CommunityMessageResourceSchema.parse({
    ...coreFields(row, ctx.replyMap),
    channelId,
    clientNonce: clientNonce && !clientNonce.startsWith("srv:") ? clientNonce : null,
    attachments,
    ...(embeds !== undefined ? { embeds } : {}),
    reactions: ctx.reactionsByMessage[row.id],
    thread: ctx.threadByMessageId?.get(row.id),
    approval: ctx.approvalByMessageId?.get(row.id),
    botCreation: ctx.botCreationByMessageId?.get(row.id),
    serverSetup: ctx.serverSetupByMessageId?.get(row.id),
    botTrigger: isV26BotTrigger ? rawBotTrigger : undefined,
  })
}

export function mapMessageForApi(
  row: ApiMessagePayloadRow,
  ctx: ApiHydratedMessageContext,
  contract: number = BUSINESS_SCHEMA_VERSION,
  channelId?: string,
) {
  if (contract !== BUSINESS_SCHEMA_VERSION) throw new Error("Message resource protocol mismatch")
  return mapMessageResource(
    row,
    ctx,
    channelId,
    row.authorId === ctx.viewerId ? row.clientNonce ?? null : null,
  )
}

export function mapMessageForWs(
  row: ApiMessagePayloadRow,
  ctx: ApiWsMessageContext,
  contract: number = BUSINESS_SCHEMA_VERSION,
  channelId?: string,
) {
  if (contract !== BUSINESS_SCHEMA_VERSION) throw new Error("Message resource protocol mismatch")
  const isBotAuthor = row.authorIsBot === true || Boolean(row.authorOwnerUserId)
  return mapMessageResource(
    row,
    {
      replyMap: ctx.replyMap,
      attachmentsByMessage: { [row.id]: ctx.resourceAttachments },
      reactionsByMessage: {},
      botCreationByMessageId: ctx.botCreation ? new Map([[row.id, ctx.botCreation]]) : undefined,
      serverSetupByMessageId: ctx.serverSetup ? new Map([[row.id, ctx.serverSetup]]) : undefined,
      botTriggerByMessageId: ctx.botTrigger ? new Map([[row.id, ctx.botTrigger]]) : undefined,
    },
    channelId,
    isBotAuthor ? null : (ctx.clientNonce ?? row.clientNonce ?? null),
  )
}

export function appendOwnerMessageAuthEmbed(
  baseEmbeds: unknown[] | string | undefined,
  auth: OwnerMessageAuthInput | undefined,
  extra?: Record<string, unknown>,
): string | undefined {
  if (!auth) return Array.isArray(baseEmbeds) ? JSON.stringify(baseEmbeds) : baseEmbeds
  const authEmbed = { kind: OWNER_MESSAGE_AUTH_EMBED_KIND, v: 1 as const, ...auth, ...extra }
  if (Array.isArray(baseEmbeds)) return JSON.stringify([...baseEmbeds, authEmbed])
  if (baseEmbeds) {
    try {
      const parsed = JSON.parse(baseEmbeds)
      if (Array.isArray(parsed)) return JSON.stringify([...parsed, authEmbed])
    } catch { /* fall through */ }
  }
  return JSON.stringify([authEmbed])
}

export function stripViewerHiddenEmbeds(embeds: unknown[], stripTriggerRequest: boolean): unknown[] {
  let out: unknown[] | null = null
  for (let i = 0; i < embeds.length; i += 1) {
    const item = embeds[i]
    const kind = item && typeof item === "object" ? (item as { kind?: unknown }).kind : undefined
    if (
      kind === "pii_redactions"
      || kind === OWNER_MESSAGE_AUTH_EMBED_KIND
      || (stripTriggerRequest && kind === "bot_trigger_request")
    ) {
      if (out === null) out = embeds.slice(0, i)
      continue
    }
    if (out !== null) out.push(item)
  }
  return out ?? embeds
}

export function stripMessageRowPiiFilterMetadataForViewer<
  T extends { authorOwnerUserId?: string | null; embeds?: unknown },
>(row: T, _viewerId?: string): Omit<T, "authorOwnerUserId"> {
  const { authorOwnerUserId: _owner, ...rest } = row
  if (!Array.isArray(rest.embeds)) {
    return rest
  }
  const stripped = stripViewerHiddenEmbeds(rest.embeds, false)
  return stripped === rest.embeds ? rest : { ...rest, embeds: stripped }
}

const HYDRATED_CARD_MESSAGE_TYPES = new Set<string>([
  "bot_creation_request",
  "server_setup_request",
  "bot_trigger_request",
  DECISION_CARD_MESSAGE_TYPE,
])

function canMapPostedMessageWithoutHydration(
  row: Pick<ApiMessagePayloadRow, "replyToId" | "friendshipId" | "type">,
): boolean {
  if (row.replyToId) return false
  if (row.friendshipId) return false
  if (row.type && HYDRATED_CARD_MESSAGE_TYPES.has(row.type)) return false
  return true
}

export async function readCommunityMessageResource(
  db: Database,
  userId: string,
  message: Parameters<typeof mapMessageForApi>[0] & { channelId: string },
  contract: CommunityContract,
  options: ApiMessageContextOptions = {},
) {
  const context = await loadApiMessageContext(
    db,
    userId,
    [message.id],
    () =>
      message.replyToId
        ? queries.communityMessage.getMessagesByIdsInScope(db, [message.replyToId], {
            channelId: message.channelId,
          })
        : Promise.resolve([]),
    {
      ...options,
      rootMessages: [message],
      ...(options.replyTarget === undefined && message.replyToId
        ? { replyTarget: { replyIds: [message.replyToId], channelIds: [message.channelId] } }
        : {}),
    },
  )
  const ctx = context(message.channelId)
  return {
    message: mapMessageForApi(message, ctx, contract, message.channelId),
    relatedMessages: ctx.relatedMessages ?? [],
    ...(ctx.prefetchedProfiles ? { prefetchedProfiles: ctx.prefetchedProfiles } : {}),
  }
}

export async function mapPostedMessageForApi(
  db: Database,
  channelId: string,
  row: ApiMessagePayloadRow,
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
  options?: { hasAttachments?: boolean; profileScope?: ActorVisibilityScope },
) {
  if (contract !== BUSINESS_SCHEMA_VERSION) throw new Error("Posted message protocol mismatch")
  if (options?.hasAttachments === false && canMapPostedMessageWithoutHydration(row)) {
    const emptyCtx: ApiHydratedMessageContext = {
      viewerId: row.authorId,
      replyMap: new Map(),
      attachmentsByMessage: {},
      reactionsByMessage: {},
    }
    return {
      message: mapMessageForApi(row, emptyCtx, contract, channelId),
      relatedMessages: [] as CommunityMessageResource[],
    }
  }
  return readCommunityMessageResource(db, row.authorId, { ...row, channelId }, contract, {
    rootReactions: false,
    ...(options?.hasAttachments === false ? { skipRootAttachments: true } : {}),
    ...(row.replyToId ? { includeReplyMedia: true, includeReplyAuthorProfiles: Boolean(options?.profileScope) } : {}),
    ...(options?.profileScope
      ? {
          profileScope: options.profileScope,
          serverId: options.profileScope.kind === "server" ? options.profileScope.serverId : null,
        }
      : {}),
  })
}

export async function loadApiMessageContext(
  db: Database,
  userId: string,
  ids: string[],
  readReplies: () => Promise<ApiMessageReplyRow[]>,
  options: ApiMessageContextOptions = {},
) {
  const canBatch =
    typeof db.batch === "function"
    && typeof queries.communityBatchReads?.batchLoadMessageContext === "function"
  const skipRoot = Boolean(options.skipEmpty && !ids.length)
  const includeRootAttachments = !skipRoot && !options.skipRootAttachments
  const includeRootReactions = options.rootReactions !== false && !skipRoot

  let attachments: MessageAttachmentRow[]
  let rootReactionsByMessage: Record<string, ApiReactionSummary[] | undefined>
  let replyRows: ApiMessageReplyRow[]
  let prefetchedProfiles: CommunityResourceProfile[] | undefined

  const baseBatchInput = {
    viewerId: userId,
    messageIds: ids,
    includeAttachments: includeRootAttachments,
    includeReactions: includeRootReactions,
    authorProfileIds: options.authorProfileIds,
    serverId: options.serverId,
    channelType: options.channelType,
    profileScope: options.profileScope,
  }
  const emptyMedia = {
    attachments: [] as MessageAttachmentRow[],
    reactionsByMessage: {} as Record<string, ApiReactionSummary[] | undefined>,
  }

  let includesReplyMedia = options.prefetchedContext?.includesReplyMedia === true
  if (options.prefetchedContext) {
    attachments = options.prefetchedContext.attachments
    rootReactionsByMessage = options.prefetchedContext.reactionsByMessage
    replyRows = options.prefetchedContext.replyRows
  } else if (canBatch && options.replyTarget) {
    const batched = await queries.communityBatchReads.batchLoadMessageContext(db, {
      ...baseBatchInput,
      replyMessageIds: options.replyTarget.replyIds,
      replyChannelIds: options.replyTarget.channelIds,
      includeReplyMedia: options.includeReplyMedia,
      includeReplyAuthorProfiles: options.includeReplyAuthorProfiles,
    })
    attachments = batched.attachments
    rootReactionsByMessage = batched.reactionsByMessage
    replyRows = batched.replyRows
    includesReplyMedia = options.includeReplyMedia === true
    if (batched.initialProfiles.length > 0) prefetchedProfiles = batched.initialProfiles
  } else if (canBatch) {
    const [batched, fetchedReplies] = await Promise.all([
      includeRootAttachments || includeRootReactions || Boolean(options.authorProfileIds?.length)
        ? queries.communityBatchReads.batchLoadMessageContext(db, baseBatchInput)
        : Promise.resolve({
            ...emptyMedia,
            replyRows: [] as ApiMessageReplyRow[],
            initialProfiles: [] as CommunityResourceProfile[],
          }),
      readReplies(),
    ])
    attachments = batched.attachments
    rootReactionsByMessage = batched.reactionsByMessage
    replyRows = fetchedReplies
    if (options.authorProfileIds?.length) prefetchedProfiles = batched.initialProfiles
  } else {
    ;[attachments, rootReactionsByMessage, replyRows] = await Promise.all([
      includeRootAttachments
        ? queries.communityAttachment.listByMessageIds(db, ids)
        : Promise.resolve([]),
      includeRootReactions
        ? loadReactionsByMessage(db, ids, userId)
        : Promise.resolve<Record<string, ApiReactionSummary[] | undefined>>({}),
      readReplies(),
    ])
  }
  const idSet = new Set(ids)
  const replies = [
    ...new Map(replyRows.map((reply) => [`${reply.channelId}:${reply.id}`, reply])).values(),
  ]
  const related = replies.filter((reply) => !reply.deletedAt && !idSet.has(reply.id))
  const relatedIds = related.map((reply) => reply.id)
  const cardRows = [
    ...new Map([...(options.rootMessages ?? []), ...related].map((row) => [row.id, row])).values(),
  ]
  const relatedMediaPromise =
    relatedIds.length === 0 || includesReplyMedia
      ? Promise.resolve(emptyMedia)
      : canBatch
        ? queries.communityBatchReads.batchLoadMessageContext(db, {
            viewerId: userId,
            messageIds: relatedIds,
            includeAttachments: true,
            includeReactions: true,
          })
        : Promise.all([
            queries.communityAttachment.listByMessageIds(db, relatedIds),
            loadReactionsByMessage(db, relatedIds, userId),
          ]).then(([replyAttachments, replyReactionsByMessage]) => ({
            attachments: replyAttachments,
            reactionsByMessage: replyReactionsByMessage,
          }))
  const [relatedMedia, sidecars] = await Promise.all([
    relatedMediaPromise,
    hydrateMessageCardSidecars(db, userId, cardRows, {
      prefetchedResponders: options.prefetchedContext?.respondedUserIdsByMessageId,
      prefetchedDismissed: options.prefetchedContext?.dismissedQuestionMessageIds,
    }),
  ])
  const allAttachmentRows = [...attachments, ...relatedMedia.attachments]
  const attachmentsByMessage = groupAttachments(allAttachmentRows)
  const reactionsByMessage: Record<string, ApiReactionSummary[] | undefined> = {
    ...rootReactionsByMessage,
    ...relatedMedia.reactionsByMessage,
  }
  const repliesByChannel = new Map<string, typeof replies>()
  for (const reply of replies) {
    let bucket = repliesByChannel.get(reply.channelId)
    if (!bucket) {
      bucket = []
      repliesByChannel.set(reply.channelId, bucket)
    }
    bucket.push(reply)
  }
  const contextCache = new Map<string, ApiHydratedMessageContext>()
  return (channelId: string): ApiHydratedMessageContext => {
    const cached = contextCache.get(channelId)
    if (cached) return cached
    const channelReplies = repliesByChannel.get(channelId) ?? []
    const replyMap = new Map(channelReplies.map((reply) => [reply.id, reply]))
    const context: ApiHydratedMessageContext = {
      viewerId: userId,
      attachmentsByMessage,
      reactionsByMessage,
      replyMap,
      ...sidecars,
      ...(prefetchedProfiles ? { prefetchedProfiles } : {}),
    }
    context.relatedMessages = channelReplies
      .filter((reply) => !reply.deletedAt && !idSet.has(reply.id))
      .map((reply) => {
        const resource = mapMessageForApi(reply, context, BUSINESS_SCHEMA_VERSION, channelId)
        delete resource.replyTo
        return resource
      })
    contextCache.set(channelId, context)
    return context
  }
}

export async function readCommunityMessageProfiles(
  db: Database,
  messages: readonly CommunityMessageResource[],
  source: ApiResourceProfileReader | ActorVisibilityScope,
) {
  const reader =
    typeof source === "function"
      ? source
      : (ids: readonly string[]) => readCommunityResourceProfiles(db, ids, source)
  const requiredIds = communityMessageProfileIds(messages)
  const profiles = CommunityMessageResourcesSchema.shape.profiles.parse(
    await reader(requiredIds),
  )
  const seenIds = new Set(profiles.map((profile) => profile.id))
  if (seenIds.size !== profiles.length || requiredIds.some((id) => !seenIds.has(id))) {
    throw new Error("Message profile missing or duplicated in resource graph")
  }
  return profiles
}
