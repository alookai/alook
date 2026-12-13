
<<<<<<< HEAD
import { attachDecisionCardResponders, attachDecisionCardViewerDismissed, BUSINESS_SCHEMA_VERSION, CommunityMessageResourceSchema, CommunityMessageResourcesSchema, communityMessageProfileIds, DECISION_CARD_MESSAGE_TYPE, hasPiiAttachmentMetadata, parsePiiAttachmentFiltersJson, queries, stripPiiFilterMetadataFromAttachment, stripPiiRedactionFilterMetadataFromEmbeds, type CommunityContract, type Database, type MentionType, type CommunityMessageResource, type CommunityMessageAttachment } from "@alook/shared"
=======
import { attachDecisionCardResponders, attachDecisionCardViewerDismissed, BUSINESS_SCHEMA_VERSION, CommunityMessageResourceSchema, CommunityMessageResourcesSchema, communityMessageProfileIds, DECISION_CARD_MESSAGE_TYPE, queries, stripPiiRedactionFilterMetadataFromEmbeds, type CommunityContract, type CommunityResourceProfile, type Database, type MentionType, type CommunityMessageResource, type CommunityMessageAttachment } from "@alook/shared"
>>>>>>> fc98a6644 (perf(api): Issue #364 Wave 3 — RateLimitDO hot window, waitUntil broadcasts, and O(1) write/CLI/daemon paths)
import type { BotCreationPayload, BotTriggerRequestPayload, FriendApprovalPayload, ServerSetupPayload } from "@alook/shared"

import { readCommunityResourceProfiles, type CommunityResourceProfileReader } from "./resource-profiles.server"
import { canonicalUserImage } from "@/lib/community/storage"
import { projectMessageWireType } from "@/lib/community/messages/message-wire-type"
import { groupAttachments, groupReactions } from "../messages/messages"
import type { Reaction } from "../models/message"

export type MessagePayloadRow = Pick<Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInScope>>[number],
  "id" | "authorId" | "authorName" | "authorImage" | "authorAvatarVersion" | "mentionType" | "replyToId" | "seq" | "createdAt"> & { content: string | null; type: string | null; embeds: unknown; authorOwnerUserId?: string | null; clientNonce?: string | null; friendshipId?: string | null; deletedAt?: string | null }

type ReplyIdentity = Pick<MessagePayloadRow, "id" | "authorId" | "authorName" | "deletedAt">

type ReplyPreview = NonNullable<CommunityMessageResource["replyTo"]>
type ThreadPreview = NonNullable<CommunityMessageResource["thread"]>

function coreFields(row: MessagePayloadRow, replyMap: ReadonlyMap<string, ReplyIdentity>) {
  return {
    ...projectMessageWireType(row.type),
    replyTo: resolveReply(row, replyMap),
    id: row.id,
    authorId: row.authorId,
    authorName: row.authorName,
    authorAvatar: canonicalUserImage(row.authorId, row.authorImage, row.authorAvatarVersion),
    authorAvatarVersion: row.authorAvatarVersion,
    // `content` is nullable in the DB (empty message with attachments) but
    // both the API response and the WS payload treat it as string; coerce
    // once here so downstream consumers don't have to null-check.
    content: row.content ?? "",
    // The `type` column can hold "default" / "system" / "thread_created".
    // GET hides "default" (undefined = default), WS returns it explicitly —
    // both are correct; we keep the difference at the variant boundary below.
    seq: row.seq,
    createdAt: row.createdAt,
    ...(row.deletedAt ? { deletedAt: row.deletedAt } : {}),
    mentionType: (row.mentionType ?? null) as MentionType | null,
    replyToId: row.replyToId,
  }
}

/**
 * Resolve the reply preview from a scope-checked replyMap. When `replyToId`
 * is set but the target is missing from the map (out-of-scope filtered out
 * upstream, or actually deleted), we return the `{ deleted: true }` sentinel
 * so the client renders "reply to [deleted]" without leaking data.
 */
function resolveReply(row: MessagePayloadRow, replyMap: ReadonlyMap<string, ReplyIdentity>): ReplyPreview | undefined {
  if (!row.replyToId) return undefined
  const target = replyMap.get(row.replyToId)
  if (!target || target.deletedAt) return { id: row.replyToId, authorName: "Deleted user", deleted: true }
  return {
    id: target.id,
    authorId: target.authorId,
    authorName: target.authorName,
  }
}

export type ApiMessageContext = {
  viewerId: string
  relatedMessages?: CommunityMessageResource[]
  replyMap: ReadonlyMap<string, ReplyIdentity>
  attachmentsByMessage: Record<string, CommunityMessageAttachment[] | undefined>
  attachmentOwnerById?: ReadonlyMap<string, string | null>
  reactionsByMessage: Record<string, Reaction[] | undefined>
  /** Optional: only channel GET surfaces a thread child; DM/thread don't. */
  threadByMessageId?: Map<string, ThreadPreview>
  /** Optional: only the DM messages route hydrates friend-approval cards. */
  approvalByMessageId?: Map<string, FriendApprovalPayload>
  botCreationByMessageId?: Map<string, BotCreationPayload>
  serverSetupByMessageId?: Map<string, ServerSetupPayload>
  botTriggerByMessageId?: Map<string, BotTriggerRequestPayload>
  respondedUserIdsByMessageId?: ReadonlyMap<string, readonly string[]>
  dismissedQuestionMessageIds?: ReadonlySet<string>
  prefetchedProfiles?: CommunityResourceProfile[]
}

export type PrefetchedMessageContext = {
  attachments: Parameters<typeof groupAttachments>[0]
  reactionsByMessage: Record<string, Reaction[] | undefined>
  replyRows: Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>>
}

type MessageContextOptions = {
  skipEmpty?: boolean
  rootReactions?: boolean
  rootMessages?: readonly (Pick<MessagePayloadRow, "id" | "type" | "friendshipId"> & { channelId?: string })[]
  preservePiiMetadataForWsDelivery?: boolean
  prefetchedContext?: PrefetchedMessageContext
  replyTarget?: { replyIds: readonly string[]; channelIds: readonly string[] }
  authorProfileIds?: readonly string[]
}

async function hydrateDecisionCardRespondersByChannel(
  db: Database,
  rows: readonly { id: string; type: string | null; channelId?: string }[],
): Promise<Map<string, string[]>> {
  const byChannel = new Map<string, string[]>()
  for (const row of rows) {
    if (row.type !== DECISION_CARD_MESSAGE_TYPE || !row.channelId) continue
    const list = byChannel.get(row.channelId) ?? []
    list.push(row.id)
    byChannel.set(row.channelId, list)
  }
  const merged = new Map<string, string[]>()
  if (byChannel.size === 0) return merged
  const entries = await Promise.all(
    [...byChannel.entries()].map(async ([channelId, questionIds]) => {
      const found = await queries.communityMessage.listReplierUserIdsByReplyTargets(db, channelId, questionIds)
      return { questionIds, found }
    }),
  )
  for (const { questionIds, found } of entries) {
    for (const id of questionIds) {
      merged.set(id, found.get(id) ?? [])
    }
  }
  return merged
}

async function loadReactionsByMessage(
  db: Database,
  messageIds: string[],
  userId: string,
): Promise<Record<string, Reaction[] | undefined>> {
  if (messageIds.length === 0) return {}
  if (typeof queries.communityReaction.summarizeReactionsByMessageIds === "function") {
    return queries.communityReaction.summarizeReactionsByMessageIds(db, messageIds, userId)
  }
  const rows = await queries.communityReaction.listReactionsByMessageIds(db, messageIds)
  return groupReactions(rows, userId)
}

export async function loadApiMessageContext(db: Database, userId: string, ids: string[], readReplies: () => ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>, options: MessageContextOptions = {}) {
  const canBatch = typeof db.batch === "function" && typeof queries.communityBatchReads?.batchLoadMessageContext === "function"
  const skipRoot = Boolean(options.skipEmpty && !ids.length)
  const includeRootAttachments = !skipRoot
  const includeRootReactions = options.rootReactions !== false && !skipRoot

  let attachments: Parameters<typeof groupAttachments>[0]
  let rootReactionsByMessage: Record<string, Reaction[] | undefined>
  let replyRows: Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>>
  let prefetchedProfiles: CommunityResourceProfile[] | undefined

  if (options.prefetchedContext) {
    attachments = options.prefetchedContext.attachments
    rootReactionsByMessage = options.prefetchedContext.reactionsByMessage
    replyRows = options.prefetchedContext.replyRows
  } else if (canBatch && options.replyTarget) {
    const batched = await queries.communityBatchReads.batchLoadMessageContext(db, {
      viewerId: userId,
      messageIds: ids,
      includeAttachments: includeRootAttachments,
      includeReactions: includeRootReactions,
      replyMessageIds: options.replyTarget.replyIds,
      replyChannelIds: options.replyTarget.channelIds,
      authorProfileIds: options.authorProfileIds,
    })
    attachments = batched.attachments
    rootReactionsByMessage = batched.reactionsByMessage
    replyRows = batched.replyRows
    if (options.authorProfileIds?.length) prefetchedProfiles = batched.initialProfiles
  } else if (canBatch) {
    const [batched, fetchedReplies] = await Promise.all([
      includeRootAttachments || includeRootReactions || Boolean(options.authorProfileIds?.length)
        ? queries.communityBatchReads.batchLoadMessageContext(db, {
            viewerId: userId,
            messageIds: ids,
            includeAttachments: includeRootAttachments,
            includeReactions: includeRootReactions,
            authorProfileIds: options.authorProfileIds,
          })
        : Promise.resolve({ attachments: [], reactionsByMessage: {}, replyRows: [], initialProfiles: [] }),
      readReplies(),
    ])
    attachments = batched.attachments
    rootReactionsByMessage = batched.reactionsByMessage
    replyRows = fetchedReplies
    if (options.authorProfileIds?.length) prefetchedProfiles = batched.initialProfiles
  } else {
    ;[attachments, rootReactionsByMessage, replyRows] = await Promise.all([
      includeRootAttachments ? queries.communityAttachment.listByMessageIds(db, ids) : Promise.resolve([]),
      includeRootReactions
        ? loadReactionsByMessage(db, ids, userId)
        : Promise.resolve<Record<string, Reaction[] | undefined>>({}),
      readReplies(),
    ])
  }
  const replies = [...new Map(replyRows.map(reply => [`${reply.channelId}:${reply.id}`, reply])).values()]
  const related = replies.filter(reply => !reply.deletedAt && !ids.includes(reply.id))
  const relatedIds = related.map(reply => reply.id)
  const cardRows = [...new Map([...(options.rootMessages ?? []), ...related].map(row => [row.id, row])).values()]
  const questionCardIds = cardRows.filter(row => row.type === DECISION_CARD_MESSAGE_TYPE).map(row => row.id)
  const relatedMediaPromise = relatedIds.length === 0
    ? Promise.resolve({ attachments: [] as Parameters<typeof groupAttachments>[0], reactionsByMessage: {} as Record<string, Reaction[] | undefined> })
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
  const [relatedMedia, approvalByMessageId, botCreationByMessageId, serverSetupByMessageId, botTriggerByMessageId, respondedUserIdsByMessageId, dismissedQuestionMessageIds] = await Promise.all([
    relatedMediaPromise,
    cardRows.some(row => row.friendshipId) ? queries.communityFriendship.hydrateApprovalsForDmMessages(db, cardRows.filter(row => row.friendshipId).map(row => row.id), userId) : Promise.resolve(new Map<string, FriendApprovalPayload>()),
    cardRows.some(row => row.type === "bot_creation_request") ? queries.communityBotCreation.hydrateCreationRequestsForDmMessages(db, cardRows.filter(row => row.type === "bot_creation_request").map(row => row.id), userId) : Promise.resolve(new Map<string, BotCreationPayload>()),
    cardRows.some(row => row.type === "server_setup_request") ? queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages(db, cardRows.filter(row => row.type === "server_setup_request").map(row => row.id), userId) : Promise.resolve(new Map<string, ServerSetupPayload>()),
    cardRows.some(row => row.type === "bot_trigger_request") ? queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages(db, cardRows.filter(row => row.type === "bot_trigger_request").map(row => row.id), userId) : Promise.resolve(new Map<string, BotTriggerRequestPayload>()),
    questionCardIds.length > 0 ? hydrateDecisionCardRespondersByChannel(db, cardRows) : Promise.resolve(new Map<string, string[]>()),
    questionCardIds.length > 0 ? queries.communityInbox.listDismissedQuestionMessageIdsForUser(db, userId, questionCardIds) : Promise.resolve(undefined),
  ])
  const allAttachmentRows = [...attachments, ...relatedMedia.attachments]
  const attachmentsByMessage = groupAttachments(allAttachmentRows)
  const attachmentOwnerById = new Map<string, string | null>()
  for (const att of allAttachmentRows) {
    if (parsePiiAttachmentFiltersJson(att.piiFilters)) {
      attachmentOwnerById.set(att.id, att.uploaderOwnerUserId ?? null)
    }
  }
  const reactionsByMessage: Record<string, Reaction[] | undefined> = { ...rootReactionsByMessage, ...relatedMedia.reactionsByMessage }
  return (channelId: string): ApiMessageContext => {
    const replyMap = new Map(replies.filter(reply => reply.channelId === channelId).map(reply => [reply.id, reply]))
    const context: ApiMessageContext = { viewerId: userId, attachmentsByMessage, attachmentOwnerById, reactionsByMessage, replyMap, approvalByMessageId, botCreationByMessageId, serverSetupByMessageId, botTriggerByMessageId, respondedUserIdsByMessageId, dismissedQuestionMessageIds, ...(prefetchedProfiles ? { prefetchedProfiles } : {}) }
    context.relatedMessages = [...replyMap.values()].filter(reply => !reply.deletedAt && !ids.includes(reply.id)).map(reply => {
      const resource = options.preservePiiMetadataForWsDelivery
        ? mapMessageResource(reply, context, channelId, null, { stripPiiFilterMetadata: false })
        : mapMessageForApi(reply, context, BUSINESS_SCHEMA_VERSION, channelId)
      delete resource.replyTo
      return resource
    })
    return context
  }
}

export async function readCommunityMessageResource(db: Database, userId: string, message: Parameters<typeof mapMessageForApi>[0] & { channelId: string }, contract: CommunityContract, options: MessageContextOptions = {}) {
  const context = await loadApiMessageContext(db, userId, [message.id], () => message.replyToId
    ? queries.communityMessage.getMessagesByIdsInScope(db, [message.replyToId], { channelId: message.channelId }) : Promise.resolve([]), {
      ...options,
      rootMessages: [message],
      ...(options.replyTarget === undefined && message.replyToId
        ? { replyTarget: { replyIds: [message.replyToId], channelIds: [message.channelId] } }
        : {}),
    })
  const ctx = context(message.channelId)
  return {
    message: mapMessageForApi(message, ctx, contract, message.channelId),
    relatedMessages: ctx.relatedMessages ?? [],
    ...(ctx.prefetchedProfiles ? { prefetchedProfiles: ctx.prefetchedProfiles } : {}),
  }
}

// Splits the DB's `type` column value into the wire's `{ type, systemKind }`
// pair. `"thread_created"` was already documented above (and in the shared
// WS type, `CommunityMessageCreate.message.type`) as a possible column
// value — verified it was never actually written by any insert anywhere in
// this codebase, purely a placeholder for exactly this feature. Reused
// here (rather than inventing a new convention value) since it maps to
// `{ type: "system", systemKind: "thread" }` so `message.tsx`'s icon branch
// can distinguish it from a bare `type: "system"` row with no known kind
// (which stays `systemKind: undefined`, falling back to the generic icon).
// Ordinary messages map to `type: "chat"` (never `undefined`) now that
// `Msg.type` is a required, exhaustive discriminator (#12). The mapper lives
// in message-wire-type so cross-scope feeds (Mentions/Marked) use the exact
// same DB-to-wire normalization as channel message responses.

function canViewerSeePiiFilterMetadata(
  row: { authorOwnerUserId?: string | null },
  viewerId: string | undefined,
): boolean {
  return Boolean(viewerId && row.authorOwnerUserId && row.authorOwnerUserId === viewerId)
}

export function stripMessageRowPiiFilterMetadataForViewer<
  T extends { authorOwnerUserId?: string | null; embeds?: unknown },
>(row: T, viewerId: string | undefined): Omit<T, "authorOwnerUserId"> {
  const { authorOwnerUserId, ...rest } = row
  if (!Array.isArray(rest.embeds) || canViewerSeePiiFilterMetadata({ authorOwnerUserId }, viewerId)) {
    return rest
  }
  const stripped = stripPiiRedactionFilterMetadataFromEmbeds(rest.embeds)
  return stripped === rest.embeds ? rest : { ...rest, embeds: stripped }
}

export function mapMessageForApi(row: MessagePayloadRow, ctx: ApiMessageContext, contract: number = BUSINESS_SCHEMA_VERSION, channelId?: string) {
  if (contract !== BUSINESS_SCHEMA_VERSION) throw new Error("Message resource protocol mismatch")
  const canViewPiiFilterMetadata = canViewerSeePiiFilterMetadata(row, ctx.viewerId)
  return mapMessageResource(row, ctx, channelId, row.authorId === ctx.viewerId ? row.clientNonce ?? null : null, {
    stripPiiFilterMetadata: !canViewPiiFilterMetadata,
    viewerId: ctx.viewerId,
    scopeAttachmentPii: true,
  })
}

function scopeAttachmentsPiiForViewer(
  attachments: CommunityMessageAttachment[],
  attachmentOwnerById: ReadonlyMap<string, string | null> | undefined,
  viewerId: string | undefined,
): CommunityMessageAttachment[] {
  if (!hasPiiAttachmentMetadata(attachments)) return attachments
  return attachments.map((attachment) => {
    if (attachment.piiFilters === undefined && attachment.piiBotId === undefined) return attachment
    const canView = Boolean(viewerId && attachmentOwnerById?.get(attachment.id) === viewerId)
    return canView ? attachment : stripPiiFilterMetadataFromAttachment(attachment)
  })
}

function mapMessageResource(
  row: MessagePayloadRow,
  ctx: Omit<ApiMessageContext, "viewerId">,
  channelId: string | undefined,
  clientNonce: string | null,
  options?: { stripPiiFilterMetadata?: boolean; viewerId?: string; scopeAttachmentPii?: boolean },
) {
  const checkedResponders = row.type === DECISION_CARD_MESSAGE_TYPE && ctx.respondedUserIdsByMessageId?.has(row.id)
    ? (ctx.respondedUserIdsByMessageId.get(row.id) ?? []).filter((uid) => uid !== row.authorId)
    : undefined
  const checkedDismissed = row.type === DECISION_CARD_MESSAGE_TYPE && ctx.dismissedQuestionMessageIds !== undefined
    ? ctx.dismissedQuestionMessageIds.has(row.id)
    : undefined
  let embeds: unknown[] | undefined = Array.isArray(row.embeds) ? row.embeds : undefined
  if (embeds !== undefined && options?.stripPiiFilterMetadata !== false) {
    embeds = stripPiiRedactionFilterMetadataFromEmbeds(embeds)
  }
  if (embeds !== undefined && checkedResponders !== undefined) {
    embeds = attachDecisionCardResponders(embeds, checkedResponders)
  }
  if (embeds !== undefined && checkedDismissed !== undefined) {
    embeds = attachDecisionCardViewerDismissed(embeds, checkedDismissed)
  }
  const rawAttachments = ctx.attachmentsByMessage[row.id] ?? []
  const attachments = options?.scopeAttachmentPii
    ? scopeAttachmentsPiiForViewer(rawAttachments, ctx.attachmentOwnerById, options.viewerId)
    : rawAttachments
  return CommunityMessageResourceSchema.parse({
    ...coreFields(row, ctx.replyMap), channelId,
    authorAvatar: canonicalUserImage(row.authorId, row.authorImage, row.authorAvatarVersion),
    clientNonce: clientNonce && !clientNonce.startsWith("srv:") ? clientNonce : null,
    attachments,
    ...(embeds !== undefined ? { embeds } : {}),
    reactions: ctx.reactionsByMessage[row.id], thread: ctx.threadByMessageId?.get(row.id),
    approval: ctx.approvalByMessageId?.get(row.id),
    botCreation: ctx.botCreationByMessageId?.get(row.id),
    serverSetup: ctx.serverSetupByMessageId?.get(row.id),
    botTrigger: ctx.botTriggerByMessageId?.get(row.id),
  })
}

const HYDRATED_CARD_MESSAGE_TYPES = new Set<string>([
  "bot_creation_request",
  "server_setup_request",
  "bot_trigger_request",
  DECISION_CARD_MESSAGE_TYPE,
])

function canMapPostedMessageWithoutHydration(
  row: Pick<MessagePayloadRow, "replyToId" | "friendshipId" | "type">,
): boolean {
  if (row.replyToId) return false
  if (row.friendshipId) return false
  if (row.type && HYDRATED_CARD_MESSAGE_TYPES.has(row.type)) return false
  return true
}

export async function mapPostedMessageForApi(
  db: Database,
  channelId: string,
  row: MessagePayloadRow,
  contract: number = BUSINESS_SCHEMA_VERSION,
  options?: { hasAttachments?: boolean },
) {
  if (contract !== BUSINESS_SCHEMA_VERSION) throw new Error("Posted message protocol mismatch")
  if (options?.hasAttachments === false && canMapPostedMessageWithoutHydration(row)) {
    const emptyCtx: ApiMessageContext = {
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
  return readCommunityMessageResource(db, row.authorId, { ...row, channelId }, contract, { rootReactions: false })
}

export type WsMessageContext = {
  replyMap: ReadonlyMap<string, ReplyIdentity>
  resourceAttachments: CommunityMessageAttachment[]
  clientNonce?: string
  botCreation?: BotCreationPayload
  serverSetup?: ServerSetupPayload
  botTrigger?: BotTriggerRequestPayload
}

export function mapMessageForWs(row: MessagePayloadRow, ctx: WsMessageContext, contract: number = BUSINESS_SCHEMA_VERSION, channelId?: string) {
  if (contract !== BUSINESS_SCHEMA_VERSION) throw new Error("Message resource protocol mismatch")
  return mapMessageResource(row, {
    replyMap: ctx.replyMap, attachmentsByMessage: { [row.id]: ctx.resourceAttachments }, reactionsByMessage: {},
    botCreationByMessageId: ctx.botCreation ? new Map([[row.id, ctx.botCreation]]) : undefined,
    serverSetupByMessageId: ctx.serverSetup ? new Map([[row.id, ctx.serverSetup]]) : undefined,
    botTriggerByMessageId: ctx.botTrigger ? new Map([[row.id, ctx.botTrigger]]) : undefined,
  }, channelId, ctx.clientNonce ?? row.clientNonce ?? null, { stripPiiFilterMetadata: false })
}

export async function readCommunityMessageProfiles(db: Database, messages: readonly CommunityMessageResource[], readProfiles: CommunityResourceProfileReader = ids => readCommunityResourceProfiles(db, ids)) {
  const requiredIds = communityMessageProfileIds(messages)
  const profiles = CommunityMessageResourcesSchema.shape.profiles.parse(await readProfiles(requiredIds))
  const seenIds = new Set(profiles.map(profile => profile.id))
  if (seenIds.size !== profiles.length || requiredIds.some(id => !seenIds.has(id))) {
    throw new Error("Message profile missing or duplicated in resource graph")
  }
  return profiles
}
