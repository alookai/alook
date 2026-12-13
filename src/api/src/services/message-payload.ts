import {
  attachDecisionCardResponders,
  attachDecisionCardViewerDismissed,
  BUSINESS_SCHEMA_VERSION,
  canonicalCommunityUserImage,
  communityMessageProfileIds,
  CommunityMessageResourceSchema,
  CommunityMessageResourcesSchema,
  DECISION_CARD_MESSAGE_TYPE,
  hasPiiAttachmentMetadata,
  parsePiiAttachmentFiltersJson,
  queries,
  stripPiiFilterMetadataFromAttachment,
  stripPiiRedactionFilterMetadataFromEmbeds,
  type BotCreationPayload,
  type BotTriggerRequestPayload,
  type CommunityMessageAttachment,
  type CommunityMessageResource,
  type CommunityResourceProfile,
  type Database,
  type FriendApprovalPayload,
  type MentionType,
  type ServerSetupPayload,
} from "@alook/shared"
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
  authorOwnerUserId?: string | null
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
}

export interface ApiWsMessageContext {
  replyMap: ReadonlyMap<string, ReplyIdentity>
  resourceAttachments: CommunityMessageAttachment[]
  clientNonce?: string
  botCreation?: BotCreationPayload
  serverSetup?: ServerSetupPayload
  botTrigger?: BotTriggerRequestPayload
}

interface MessageContextOptions {
  skipEmpty?: boolean
  rootReactions?: boolean
  rootMessages?: readonly (Pick<ApiMessagePayloadRow, "id" | "type" | "friendshipId"> & {
    channelId?: string
  })[]
  preservePiiMetadataForWsDelivery?: boolean
}

export type ApiResourceProfileReader = (
  userIds: readonly string[],
) => Promise<CommunityResourceProfile[]>

export function readCommunityResourceProfiles(db: Database, userIds: readonly string[]) {
  return queries.communityUserProfile.getResourceProfiles(db, userIds)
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
      const found = await queries.communityMessage.listReplierUserIdsByReplyTargets(
        db,
        channelId,
        questionIds,
      )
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
): Promise<Record<string, ApiReactionSummary[] | undefined>> {
  if (messageIds.length === 0) return {}
  if (typeof queries.communityReaction.summarizeReactionsByMessageIds === "function") {
    return queries.communityReaction.summarizeReactionsByMessageIds(db, messageIds, userId)
  }
  const rows = await queries.communityReaction.listReactionsByMessageIds(db, messageIds)
  return groupReactions(rows, userId)
}

function canViewerSeePiiFilterMetadata(
  row: { authorOwnerUserId?: string | null },
  viewerId: string | undefined,
): boolean {
  return Boolean(viewerId && row.authorOwnerUserId && row.authorOwnerUserId === viewerId)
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
  row: ApiMessagePayloadRow,
  ctx: Omit<ApiHydratedMessageContext, "viewerId">,
  channelId: string | undefined,
  clientNonce: string | null,
  options?: { stripPiiFilterMetadata?: boolean; viewerId?: string; scopeAttachmentPii?: boolean },
) {
  const checkedResponders =
    row.type === DECISION_CARD_MESSAGE_TYPE && ctx.respondedUserIdsByMessageId?.has(row.id)
      ? (ctx.respondedUserIdsByMessageId.get(row.id) ?? []).filter((uid) => uid !== row.authorId)
      : undefined
  const checkedDismissed =
    row.type === DECISION_CARD_MESSAGE_TYPE && ctx.dismissedQuestionMessageIds !== undefined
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
    ...coreFields(row, ctx.replyMap),
    channelId,
    authorAvatar: canonicalCommunityUserImage(row.authorId, row.authorImage, row.authorAvatarVersion),
    clientNonce: clientNonce && !clientNonce.startsWith("srv:") ? clientNonce : null,
    attachments,
    ...(embeds !== undefined ? { embeds } : {}),
    reactions: ctx.reactionsByMessage[row.id],
    thread: ctx.threadByMessageId?.get(row.id),
    approval: ctx.approvalByMessageId?.get(row.id),
    botCreation: ctx.botCreationByMessageId?.get(row.id),
    serverSetup: ctx.serverSetupByMessageId?.get(row.id),
    botTrigger: ctx.botTriggerByMessageId?.get(row.id),
  })
}

export function mapMessageForApi(
  row: ApiMessagePayloadRow,
  ctx: ApiHydratedMessageContext,
  contract: number = BUSINESS_SCHEMA_VERSION,
  channelId?: string,
) {
  if (contract !== BUSINESS_SCHEMA_VERSION) throw new Error("Message resource protocol mismatch")
  const canViewPiiFilterMetadata = canViewerSeePiiFilterMetadata(row, ctx.viewerId)
  return mapMessageResource(
    row,
    ctx,
    channelId,
    row.authorId === ctx.viewerId ? row.clientNonce ?? null : null,
    {
      stripPiiFilterMetadata: !canViewPiiFilterMetadata,
      viewerId: ctx.viewerId,
      scopeAttachmentPii: true,
    },
  )
}

export function mapMessageForWs(
  row: ApiMessagePayloadRow,
  ctx: ApiWsMessageContext,
  contract: number = BUSINESS_SCHEMA_VERSION,
  channelId?: string,
) {
  if (contract !== BUSINESS_SCHEMA_VERSION) throw new Error("Message resource protocol mismatch")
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
    ctx.clientNonce ?? row.clientNonce ?? null,
    { stripPiiFilterMetadata: false },
  )
}

export async function loadApiMessageContext(
  db: Database,
  userId: string,
  ids: string[],
  readReplies: () => ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>,
  options: MessageContextOptions = {},
) {
  const [attachments, rootReactionsByMessage, replyRows] = await Promise.all([
    options.skipEmpty && !ids.length
      ? Promise.resolve([])
      : queries.communityAttachment.listByMessageIds(db, ids),
    options.rootReactions === false || (options.skipEmpty && !ids.length)
      ? Promise.resolve<Record<string, ApiReactionSummary[] | undefined>>({})
      : loadReactionsByMessage(db, ids, userId),
    readReplies(),
  ])
  const replies = [
    ...new Map(replyRows.map((reply) => [`${reply.channelId}:${reply.id}`, reply])).values(),
  ]
  const related = replies.filter((reply) => !reply.deletedAt && !ids.includes(reply.id))
  const relatedIds = related.map((reply) => reply.id)
  const cardRows = [
    ...new Map([...(options.rootMessages ?? []), ...related].map((row) => [row.id, row])).values(),
  ]
  const questionCardIds = cardRows
    .filter((row) => row.type === DECISION_CARD_MESSAGE_TYPE)
    .map((row) => row.id)
  const [
    replyAttachments,
    replyReactionsByMessage,
    approvalByMessageId,
    botCreationByMessageId,
    serverSetupByMessageId,
    botTriggerByMessageId,
    respondedUserIdsByMessageId,
    dismissedQuestionMessageIds,
  ] = await Promise.all([
    relatedIds.length
      ? queries.communityAttachment.listByMessageIds(db, relatedIds)
      : Promise.resolve([]),
    relatedIds.length
      ? loadReactionsByMessage(db, relatedIds, userId)
      : Promise.resolve<Record<string, ApiReactionSummary[] | undefined>>({}),
    cardRows.some((row) => row.friendshipId)
      ? queries.communityFriendship.hydrateApprovalsForDmMessages(
          db,
          cardRows.filter((row) => row.friendshipId).map((row) => row.id),
          userId,
        )
      : Promise.resolve(new Map<string, FriendApprovalPayload>()),
    cardRows.some((row) => row.type === "bot_creation_request")
      ? queries.communityBotCreation.hydrateCreationRequestsForDmMessages(
          db,
          cardRows.filter((row) => row.type === "bot_creation_request").map((row) => row.id),
          userId,
        )
      : Promise.resolve(new Map<string, BotCreationPayload>()),
    cardRows.some((row) => row.type === "server_setup_request")
      ? queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages(
          db,
          cardRows.filter((row) => row.type === "server_setup_request").map((row) => row.id),
          userId,
        )
      : Promise.resolve(new Map<string, ServerSetupPayload>()),
    cardRows.some((row) => row.type === "bot_trigger_request")
      ? queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages(
          db,
          cardRows.filter((row) => row.type === "bot_trigger_request").map((row) => row.id),
          userId,
        )
      : Promise.resolve(new Map<string, BotTriggerRequestPayload>()),
    questionCardIds.length > 0
      ? hydrateDecisionCardRespondersByChannel(db, cardRows)
      : Promise.resolve(new Map<string, string[]>()),
    questionCardIds.length > 0
      ? queries.communityInbox.listDismissedQuestionMessageIdsForUser(db, userId, questionCardIds)
      : Promise.resolve(undefined),
  ])
  const allAttachmentRows = [...attachments, ...replyAttachments]
  const attachmentsByMessage = groupAttachments(allAttachmentRows)
  const attachmentOwnerById = new Map<string, string | null>()
  for (const att of allAttachmentRows) {
    if (parsePiiAttachmentFiltersJson(att.piiFilters)) {
      attachmentOwnerById.set(att.id, att.uploaderOwnerUserId ?? null)
    }
  }
  const reactionsByMessage: Record<string, ApiReactionSummary[] | undefined> = {
    ...rootReactionsByMessage,
    ...replyReactionsByMessage,
  }
  return (channelId: string): ApiHydratedMessageContext => {
    const replyMap = new Map(
      replies.filter((reply) => reply.channelId === channelId).map((reply) => [reply.id, reply]),
    )
    const context: ApiHydratedMessageContext = {
      viewerId: userId,
      attachmentsByMessage,
      attachmentOwnerById,
      reactionsByMessage,
      replyMap,
      approvalByMessageId,
      botCreationByMessageId,
      serverSetupByMessageId,
      botTriggerByMessageId,
      respondedUserIdsByMessageId,
      dismissedQuestionMessageIds,
    }
    context.relatedMessages = [...replyMap.values()]
      .filter((reply) => !reply.deletedAt && !ids.includes(reply.id))
      .map((reply) => {
        const resource = options.preservePiiMetadataForWsDelivery
          ? mapMessageResource(reply, context, channelId, null, { stripPiiFilterMetadata: false })
          : mapMessageForApi(reply, context, BUSINESS_SCHEMA_VERSION, channelId)
        delete resource.replyTo
        return resource
      })
    return context
  }
}

export async function readCommunityMessageProfiles(
  db: Database,
  messages: readonly CommunityMessageResource[],
  readProfiles: ApiResourceProfileReader = (ids) => readCommunityResourceProfiles(db, ids),
) {
  const requiredIds = communityMessageProfileIds(messages)
  const profiles = CommunityMessageResourcesSchema.shape.profiles.parse(
    await readProfiles(requiredIds),
  )
  const seenIds = new Set(profiles.map((profile) => profile.id))
  if (seenIds.size !== profiles.length || requiredIds.some((id) => !seenIds.has(id))) {
    throw new Error("Message profile missing or duplicated in resource graph")
  }
  return profiles
}
