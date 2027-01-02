import { CommunityResourceProfileSchema } from "./profile-resource"
export { CommunityResourceProfileSchema } from "./profile-resource"
import { z } from "zod"
import { COMMUNITY_RESOURCE_CONTRACT_VERSION } from "./contract"
import { FriendApprovalPayloadSchema } from "./friend-approval"
import { FORUM_ARCHIVE_TAG, PARTICIPANT_SOURCE } from "../constants/community"
import { BotCreationPayloadSchema } from "./bot-creation"
import { ServerSetupPayloadSchema } from "./server-setup"
import { PiiAttachmentFiltersSchema } from "./pii-redactions"
import { V26BotTriggerRequestPayloadSchema } from "./bot-trigger-request"
import { LocalWakesArraySchema } from "./local-wakes"
import { isSystemMessageType } from "./message-types"

const id = z.string().min(1)
const nullableId = id.nullable()
export const COMMUNITY_CONVERSATION_ANCHOR_MISSING = "conversation_anchor_missing"
export { COMMUNITY_INBOX_CONTEXT_HEADER } from "./contract"
const storedArchivedSchema = z.union([z.boolean(), z.literal(0), z.literal(1)]).transform((value) => value === true || value === 1)

export const ServerBadgeSchema = z.enum(["official", "partner"])
export type ServerBadge = z.infer<typeof ServerBadgeSchema>

export function resolveServerBadge(input: {
  badge?: ServerBadge | null
  official?: boolean
}): ServerBadge | null {
  if (input.badge !== undefined) return input.badge
  return input.official ? "official" : null
}

export const CommunityServerResourceSchema = z.object({
  id: z.string().min(1),
  position: z.number().int().nonnegative(),
  name: z.string(),
  discriminator: z.string(),
  description: z.string(),
  ownerId: z.string(),
  icon: z.string().nullable(),
  official: z.boolean(),
  badge: ServerBadgeSchema.nullable().optional(),
  isOwner: z.boolean(),
  invitePolicy: z.enum(["everyone", "admins_only"]).optional(),
  privateChannelCreatePolicy: z.enum(["everyone", "admins_only"]).optional(),
  defaultNotificationLevel: z.enum(["all", "mentions"]).optional(),
  theme: z.string().nullable().optional(),
})

export const CommunityCategoryResourceSchema = z.object({
  id: z.string().min(1),
  serverId: z.string().min(1),
  name: z.string(),
  position: z.number(),
  private: z.boolean(),
  creatorId: z.string().nullable(),
})

export const CommunityChannelResourceSchema = z.object({
  id,
  type: z.enum(["text", "forum", "thread", "dm", "group_dm"]),
  serverId: nullableId,
  categoryId: nullableId,
  name: z.string().nullable(),
  topic: z.string(),
  parentChannelId: nullableId,
  parentMessageId: nullableId,
  creatorId: nullableId,
  position: z.number(),
  archived: z.boolean(),
  postingPolicy: z.enum(["everyone", "admins_only"]).optional(),
  botDefaultPermission: z.enum(["write", "read", "none"]).optional(),
  defaultNotificationLevel: z.enum(["all", "mentions", "nothing"]).nullable().optional(),
  createdAt: z.string(),
  lastMessageAt: z.string().nullable(),
  messageCount: z.number().int().nonnegative(),
  pinnedAt: z.string().nullable().optional(),
})

export const CommunityChannelIdentitySchema = CommunityChannelResourceSchema.pick({
  id: true, type: true, serverId: true, name: true, parentChannelId: true,
  parentMessageId: true, creatorId: true, archived: true, lastMessageAt: true, createdAt: true,
}).strip()

export const CommunityAccessDecisionSchema = z.object({
  channelId: id,
  canRead: z.boolean(),
  canSend: z.boolean(),
  canCreateDiscussion: z.boolean(),
  isPrivate: z.boolean().optional(),
})

export const CommunityMessageAttachmentSchema = z.object({
  id,
  name: z.string(),
  url: z.string(),
  thumbnailUrl: z.string().nullable(),
  contentType: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  width: z.number().int().nonnegative().nullable(),
  height: z.number().int().nonnegative().nullable(),
  displayMode: z.literal("sticker").nullable().optional(),
  piiFiltered: z.literal(true).optional(),
  piiFilters: PiiAttachmentFiltersSchema.optional(),
  piiBotId: id.optional(),
})



export const CommunityMessageThreadParticipantSchema = CommunityResourceProfileSchema.pick({ id: true, name: true, avatar: true, avatarVersion: true })
const messageThreadSchema = z.object({
  id,
  name: CommunityChannelResourceSchema.shape.name,
  messageCount: CommunityChannelResourceSchema.shape.messageCount,
  lastReplyAt: CommunityChannelResourceSchema.shape.lastMessageAt.optional(),
  creatorId: CommunityChannelResourceSchema.shape.creatorId.optional(),
  createdAt: CommunityChannelResourceSchema.shape.createdAt.optional(),
  archived: CommunityChannelResourceSchema.shape.archived.optional(),
  tags: z.array(z.string()).optional(),
  firstMessageId: id.nullable().optional(),
  participants: z.array(CommunityMessageThreadParticipantSchema).optional(),
  participantCount: z.number().int().nonnegative().optional(),
  pinnedAt: CommunityChannelResourceSchema.shape.pinnedAt,
})
export const CommunityMessageResourceSchema = z.object({
  id,
  channelId: id,
  seq: z.number().int().nonnegative(),
  authorId: id,
  createdAt: z.string(),
  deletedAt: z.string().nullable().optional(),
  type: z.enum(["chat", "system", "question"]),
  content: z.string(),
  replyToId: nullableId,
  clientNonce: z.string().nullable(),
  attachments: z.array(CommunityMessageAttachmentSchema),
  systemKind: z.literal("thread").optional(),
  authorName: z.string().optional(),
  authorAvatar: z.string().nullable().optional(),
  authorAvatarVersion: z.number().int().nonnegative().optional(),
  mentionType: z.literal("everyone").nullable().optional(),
  replyTo: z.object({
    id,
    authorId: id.optional(),
    authorName: z.string(),
    deleted: z.boolean().optional(),
  }).refine(reply => reply.deleted === true || reply.authorId !== undefined, { error: "Live reply author identity missing" }).optional(),
  embeds: z.array(z.unknown()).optional(),
  reactions: z.array(z.object({
    emoji: z.string(),
    count: z.number().int().nonnegative(),
    me: z.boolean(),
    userIds: z.array(id),
  })).optional(),
  thread: messageThreadSchema.optional(),
  approval: FriendApprovalPayloadSchema.optional(),
  botCreation: BotCreationPayloadSchema.optional(),
  serverSetup: ServerSetupPayloadSchema.optional(),
  botTrigger: V26BotTriggerRequestPayloadSchema.optional(),
})

const CommunityMessagePositionSchema = CommunityMessageResourceSchema.pick({
  id: true, channelId: true, seq: true, authorId: true,
})

export function communityMessageProfileIds(messages: readonly Pick<CommunityMessageResource, "authorId" | "replyTo" | "approval">[]) {
  return [...new Set(messages.flatMap(message => [
    message.authorId,
    ...(message.replyTo?.authorId && message.replyTo.deleted !== true ? [message.replyTo.authorId] : []),
    ...(message.approval ? [
      message.approval.otherProfile.id,
      message.approval.botProfile.id,
      ...(message.approval.waitingOnProfile ? [message.approval.waitingOnProfile.id] : []),
    ] : []),
  ]))]
}

export function validateMessageProfileGraph(
  messages: readonly CommunityMessageResource[],
  profiles: readonly { id: string }[],
  ctx: z.RefinementCtx,
) {
  const ids = new Set(profiles.map(profile => profile.id))
  if (ids.size !== profiles.length || communityMessageProfileIds(messages).some(id => !ids.has(id))) {
    ctx.addIssue({ code: "custom", path: ["profiles"], message: "Message profile missing or duplicated in resource graph" })
  }
}

export const CommunityMessageResourcesSchema = z.object({
  messages: z.array(CommunityMessageResourceSchema),
  profiles: z.array(CommunityResourceProfileSchema),
}).superRefine((resources, ctx) => {
  validateMessageProfileGraph(resources.messages, resources.profiles, ctx)
})

function validateRelatedMessageGraph(read: { messages: CommunityMessageResource[]; relatedMessages?: CommunityMessageResource[]; opener?: CommunityMessageResource; profiles: z.infer<typeof CommunityResourceProfileSchema>[] }, ctx: z.RefinementCtx) {
  const roots = [...read.messages, ...(read.opener ? [read.opener] : [])]
  if (read.relatedMessages?.length) {
    const rootReplyKeys = new Set<string>()
    for (const root of roots) {
      if (root.replyToId) rootReplyKeys.add(`${root.channelId}\0${root.replyToId}`)
    }
    if (read.relatedMessages.some(message => !rootReplyKeys.has(`${message.channelId}\0${message.id}`))) {
      ctx.addIssue({ code: "custom", path: ["relatedMessages"], message: "Reply resource scope mismatch" })
    }
  }
  const all = [...roots, ...(read.relatedMessages ?? [])]
  if (new Set(all.map(message => message.id)).size !== all.length) ctx.addIssue({ code: "custom", path: ["relatedMessages"], message: "Duplicated message resource" })
  validateMessageProfileGraph(all, read.profiles, ctx)
}

export const CommunityReadStateResourceSchema = z.object({
  channelId: id,
  lastReadMessageId: nullableId,
  lastReadAt: z.string().nullable(),
  lastReadSeq: z.number().int().nonnegative(),
})

export const CommunityServerMembershipResourceSchema = z.object({
  serverId: id, userId: id, memberId: id, role: z.string(),
})

export const CommunityChannelMembershipResourceSchema = z.object({
  channelId: id,
  userId: id,
  relation: z.enum(["access", "notify"]),
  source: z.enum([...Object.values(PARTICIPANT_SOURCE), "explicit", "inherited", "admin", "access-decision"]),
})

export const CommunityMemberRelationSchema = CommunityChannelMembershipResourceSchema.extend({
  isCreator: z.boolean(),
  role: z.string().nullable(),
  memberId: nullableId,
  addedBy: nullableId.optional(),
  addedAt: z.string().optional(),
})


export const CommunityPageSchema = z.object({
  olderCursor: z.string().nullable(),
  newerCursor: z.string().nullable(),
  hasMoreOlder: z.boolean(),
  hasMoreNewer: z.boolean(),
  latestSeq: z.number().int().nonnegative(),
})

const envelope = { contractVersion: z.literal(COMMUNITY_RESOURCE_CONTRACT_VERSION), channelId: id }
export const CommunityResourceBundleSchema = CommunityMessageResourcesSchema.safeExtend({
  viewerId: id,
  servers: z.array(CommunityServerResourceSchema), serverMemberships: z.array(CommunityServerMembershipResourceSchema),
  channels: z.array(CommunityChannelResourceSchema), memberships: z.array(CommunityChannelMembershipResourceSchema),
  categories: z.array(CommunityCategoryResourceSchema).optional(),
  dmPeers: z.array(z.object({ channelId: id, userId: id })).optional(),
}).superRefine((bundle, ctx) => {
  const channels = new Set(bundle.channels.map(row => row.id))
  const servers = new Set(bundle.servers.map(row => row.id))
  const categories = bundle.categories ?? []
  const dmPeers = bundle.dmPeers ?? []
  const dmChannels = new Set(bundle.channels.filter(row => row.type === "dm").map(row => row.id))
  const profiles = new Set(bundle.profiles.map(row => row.id))
  const readableCategories = new Map(bundle.channels.flatMap(row => row.categoryId ? [[row.categoryId, row.serverId] as const] : []))
  const viewerServerIds = new Set<string>()
  const serverMembershipKeys = new Set<string>()
  for (const member of bundle.serverMemberships) {
    serverMembershipKeys.add(`${member.serverId}:${member.userId}`)
    if (member.userId === bundle.viewerId) viewerServerIds.add(member.serverId)
  }
  const viewerAccessChannelIds = new Set<string>()
  const membershipKeys = new Set<string>()
  for (const member of bundle.memberships) {
    membershipKeys.add(`${member.channelId}:${member.userId}:${member.relation}`)
    if (member.userId === bundle.viewerId && member.relation === "access") viewerAccessChannelIds.add(member.channelId)
  }
  if (channels.size !== bundle.channels.length || servers.size !== bundle.servers.length
    || new Set(categories.map(row => row.id)).size !== categories.length
    || categories.some(row => readableCategories.get(row.id) !== row.serverId)
    || new Set(dmPeers.map(row => row.channelId)).size !== dmPeers.length
    || dmPeers.some(row => !dmChannels.has(row.channelId) || row.userId === bundle.viewerId || !profiles.has(row.userId))
    || new Set(bundle.messages.map(row => row.id)).size !== bundle.messages.length
    || profiles.size !== bundle.profiles.length
    || membershipKeys.size !== bundle.memberships.length
    || serverMembershipKeys.size !== bundle.serverMemberships.length
    || bundle.messages.some(row => !channels.has(row.channelId))
    || bundle.servers.some(row => !viewerServerIds.has(row.id))
    || bundle.channels.some(row => !viewerAccessChannelIds.has(row.id))
    || bundle.channels.some(row => row.serverId !== null && !servers.has(row.serverId) || row.parentChannelId !== null && !channels.has(row.parentChannelId))
    || bundle.memberships.some(row => row.userId !== bundle.viewerId || !channels.has(row.channelId))
    || bundle.serverMemberships.some(row => row.userId !== bundle.viewerId || !servers.has(row.serverId))) ctx.addIssue({ code: "custom", message: "Resource bundle scope mismatch" })
})
export type CommunityResourceBundle = z.infer<typeof CommunityResourceBundleSchema>

export const CommunityResolvedChannelRefSchema = z.discriminatedUnion("status", [
  z.object({
    ref: z.string().min(1),
    status: z.literal("ready"),
    serverId: nullableId,
    channelId: id,
  }),
  z.object({
    ref: z.string().min(1),
    status: z.enum(["forbidden", "missing"]),
  }),
])

export const CommunityMessageRefsSchema = z.object({
  servers: z.array(CommunityServerResourceSchema),
  channels: z.array(CommunityChannelResourceSchema),
  resolvedRefs: z.array(CommunityResolvedChannelRefSchema),
}).superRefine((refs, ctx) => {
  const serverIds = new Set(refs.servers.map(row => row.id))
  const channelById = new Map(refs.channels.map(row => [row.id, row]))
  const refKeys = new Set(refs.resolvedRefs.map(row => row.ref))
  if (
    serverIds.size !== refs.servers.length
    || channelById.size !== refs.channels.length
    || refKeys.size !== refs.resolvedRefs.length
  ) {
    ctx.addIssue({ code: "custom", message: "Duplicated ref resource" })
    return
  }
  for (const channel of refs.channels) {
    const isGroupScoped = channel.type === "group_dm" || channel.type === "dm"
      || (channel.type === "thread" && channel.serverId === null && channel.parentChannelId !== null
        && (channelById.get(channel.parentChannelId)?.type === "group_dm" || channelById.get(channel.parentChannelId)?.type === "dm"))
    if (!isGroupScoped && (channel.serverId === null || !serverIds.has(channel.serverId))) {
      ctx.addIssue({ code: "custom", path: ["channels"], message: "Ref channel server missing" })
    }
    if (channel.parentChannelId !== null && !channelById.has(channel.parentChannelId)) {
      ctx.addIssue({ code: "custom", path: ["channels"], message: "Ref channel parent missing" })
    }
  }
  for (const resolved of refs.resolvedRefs) {
    if (resolved.status !== "ready") continue
    const channel = channelById.get(resolved.channelId)
    const serverMatches = resolved.serverId === null
      ? channel?.serverId === null
      : serverIds.has(resolved.serverId) && channel?.serverId === resolved.serverId
    if (!channel || !serverMatches) {
      ctx.addIssue({ code: "custom", path: ["resolvedRefs"], message: "Resolved ref target missing from resources" })
    }
  }
})

export const CommunityChannelReadSchema = z.object({ ...envelope, channel: CommunityChannelResourceSchema, access: CommunityAccessDecisionSchema })
export const CommunityMessagesReadSchema = CommunityMessageResourcesSchema.safeExtend({ ...envelope, page: CommunityPageSchema,
  relatedMessages: z.array(CommunityMessageResourceSchema).optional(),
  refs: CommunityMessageRefsSchema.optional(),
  surfaceReceipt: z.object({
    channelId: id,
    surfaceKind: z.enum(["channel", "forum", "thread", "dm", "group_dm"]),
  }),
}).superRefine(validateRelatedMessageGraph)
export const CommunityConversationEntryReadSchema = CommunityMessagesReadSchema.safeExtend({
  viewerId: id,
  peer: CommunityResourceProfileSchema.nullable(),
  channel: CommunityChannelResourceSchema,
  access: CommunityAccessDecisionSchema.extend({ canRead: z.literal(true) }),
  readState: CommunityReadStateResourceSchema,
  readStateRevision: z.number().int().nonnegative(),
  newBoundary: z.object({
    afterSeq: CommunityReadStateResourceSchema.shape.lastReadSeq,
    target: CommunityMessagePositionSchema.nullable(),
  }),
  forumFeed: z.lazy(() => CommunityThreadsReadSchema).optional(),
  opener: CommunityMessageResourceSchema.optional(),
  parent: CommunityChannelResourceSchema.optional(),
  pinnedMessageIds: z.array(id).optional(),
  selection: z.object({
    reason: z.enum(["explicit_anchor", "read_pointer", "tail", "read_pointer_missing"]),
    anchorMessageId: nullableId,
  }),
}).superRefine((entry, ctx) => {
  if (entry.newBoundary.afterSeq > Math.max(entry.readState.lastReadSeq, entry.page.latestSeq)) {
    ctx.addIssue({ code: "custom", path: ["newBoundary"], message: "Conversation New snapshot mismatch" })
  }
  if (entry.newBoundary.target) {
    const target = entry.newBoundary.target
    const message = entry.messages.find((item) => item.id === target.id)
    if (
      entry.channel.type === "forum"
      || target.channelId !== entry.channelId
      || target.authorId === entry.viewerId
      || target.seq <= entry.newBoundary.afterSeq
      || target.seq > entry.page.latestSeq
      || (message && (message.seq !== target.seq || message.authorId !== target.authorId || isSystemMessageType(message.type)))
    ) {
      ctx.addIssue({ code: "custom", path: ["newBoundary", "target"], message: "Conversation New target mismatch" })
    }
  }
  for (const [path, channelId] of [
    [["channel", "id"], entry.channel.id],
    [["access", "channelId"], entry.access.channelId],
    [["readState", "channelId"], entry.readState.channelId],
    [["surfaceReceipt", "channelId"], entry.surfaceReceipt.channelId],
    ...entry.messages.map((message, index) => [["messages", index, "channelId"], message.channelId] as const),
  ] as const) {
    if (channelId !== entry.channelId) ctx.addIssue({ code: "custom", path: [...path], message: "Conversation entry scope mismatch" })
  }
  const isDmSidechat = entry.channel.type === "thread" && entry.parent?.type === "dm"
  if (
    (entry.channel.type === "dm" && entry.peer === null)
    || (entry.channel.type !== "dm" && !isDmSidechat && entry.peer !== null)
    || entry.peer?.id === entry.viewerId
  ) {
    ctx.addIssue({ code: "custom", path: ["peer"], message: "Conversation entry peer mismatch" })
  }
  if (entry.opener && (entry.channel.type !== "thread" || entry.opener.id !== entry.channel.parentMessageId || entry.opener.channelId !== entry.channel.parentChannelId)) ctx.addIssue({ code: "custom", path: ["opener"], message: "Conversation entry opener scope mismatch" })
  if (
    entry.parent
    && (entry.channel.type !== "thread"
      || entry.parent.id !== entry.channel.parentChannelId
      || entry.parent.serverId !== entry.channel.serverId
      || (entry.parent.type !== "text"
        && entry.parent.type !== "forum"
        && entry.parent.type !== "group_dm"
        && entry.parent.type !== "dm"))
  ) {
    ctx.addIssue({ code: "custom", path: ["parent"], message: "Conversation entry parent scope mismatch" })
  }
  if (entry.forumFeed && (entry.channel.type !== "forum" || entry.forumFeed.channelId !== entry.channelId || entry.forumFeed.channel.id !== entry.channelId
    || entry.forumFeed.channel.serverId !== entry.channel.serverId || entry.forumFeed.threads.some(thread => thread.parentChannelId !== entry.channelId || thread.serverId !== entry.channel.serverId))) ctx.addIssue({ code: "custom", path: ["forumFeed"], message: "Conversation entry forum scope mismatch" })
  if (entry.forumFeed) {
    const feed = entry.forumFeed, children = new Set(feed.threads.map(thread => thread.id)), profiles = new Set(feed.included.profiles.map(profile => profile.id))
    const openers = new Set(feed.threads.flatMap(thread => thread.parentMessageId ? [thread.parentMessageId] : []))
    if (feed.included.messages.some(message => message.channelId !== entry.channelId && !children.has(message.channelId))
      || feed.included.tags.some(row => !openers.has(row.messageId)) || feed.included.participantCounts.some(row => !children.has(row.channelId))
      || feed.included.members.some(member => !children.has(member.channelId) || member.relation !== "notify" || !profiles.has(member.userId))) ctx.addIssue({ code: "custom", path: ["forumFeed", "included"], message: "Conversation entry forum included scope mismatch" })
  }
  const surfaceKind = entry.channel.type === "text" ? "channel" : entry.channel.type
  if (entry.surfaceReceipt.surfaceKind !== surfaceKind) ctx.addIssue({ code: "custom", path: ["surfaceReceipt", "surfaceKind"], message: "Conversation entry surface mismatch" })
  if (entry.channel.archived && (
    entry.channel.type !== "thread" || !entry.channel.serverId || entry.parent?.type !== "forum"
    || entry.parent.archived || entry.parent.parentChannelId || entry.access.canCreateDiscussion
    || entry.opener?.deletedAt || entry.opener?.thread?.id !== entry.channel.id
    || !entry.opener.thread.tags?.includes(FORUM_ARCHIVE_TAG)
  )) ctx.addIssue({ code: "custom", path: ["channel", "archived"], message: "Conversation entry is archived" })
  const anchored = entry.selection.reason === "explicit_anchor" || entry.selection.reason === "read_pointer"
  if (anchored !== (entry.selection.anchorMessageId !== null)) ctx.addIssue({ code: "custom", path: ["selection"], message: "Conversation entry selection mismatch" })
  if (entry.selection.reason === "read_pointer" && entry.selection.anchorMessageId !== entry.readState.lastReadMessageId) ctx.addIssue({ code: "custom", path: ["selection", "anchorMessageId"], message: "Conversation entry read pointer mismatch" })
  if (entry.selection.reason === "read_pointer_missing" && entry.readState.lastReadMessageId === null) ctx.addIssue({ code: "custom", path: ["selection", "reason"], message: "Conversation entry missing read pointer" })
})
export const CommunityMessageReadSchema = z.object({ ...envelope,
  message: CommunityMessageResourceSchema, relatedMessages: z.array(CommunityMessageResourceSchema).optional(), profiles: CommunityMessageResourcesSchema.shape.profiles,
}).superRefine((read, ctx) => {
  if (read.message.channelId !== read.channelId) ctx.addIssue({ code: "custom", path: ["message", "channelId"], message: "Message resource scope mismatch" })
  validateRelatedMessageGraph({ messages: [read.message], relatedMessages: read.relatedMessages, profiles: read.profiles }, ctx)
})
export const CommunityMessagePostedReplySchema = z.object({
  message: CommunityMessageResourceSchema,
  relatedMessages: z.array(CommunityMessageResourceSchema).optional(),
  profiles: CommunityMessageResourcesSchema.shape.profiles,
  deduped: z.boolean(),
})
export const CommunityMessagePostedSchema = CommunityMessageReadSchema.safeExtend({
  deduped: z.boolean(),
  threadId: id.optional(),
  thread: CommunityChannelResourceSchema.optional(),
  initialReply: CommunityMessagePostedReplySchema.optional(),
  localWakes: LocalWakesArraySchema.optional(),
})
export const CommunityMembersReadSchema = z.object({
  ...envelope,
  relation: z.enum(["access", "notify"]),
  members: z.array(CommunityMemberRelationSchema),
  profiles: z.array(CommunityResourceProfileSchema),
  page: z.object({ nextCursor: z.string().nullable(), hasMore: z.boolean() }).optional(),
})
export const CommunityThreadsReadSchema = z.object({ ...envelope, channel: CommunityChannelResourceSchema,
  threads: z.array(CommunityChannelResourceSchema),
  included: CommunityMessageResourcesSchema.safeExtend({ members: z.array(CommunityMemberRelationSchema),
    tags: z.array(z.object({ messageId: id, tag: z.string() })),
    participantCounts: z.array(z.object({ channelId: id, count: z.number().int().nonnegative() })) }),
  page: z.object({ nextCursor: z.string().nullable(), hasMore: z.boolean() }) })
export const CommunityReadAdvanceSchema = z.object({ ...envelope, changed: z.boolean(), targetSeq: z.number().int().nonnegative(), revision: z.number().int().nonnegative() })
export const CommunityInviteJoinTargetSchema = z.object({ serverId: CommunityServerResourceSchema.shape.id }).strip()
export const API_ERROR_DOMAIN_CODE_RE = /^(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)*|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/
export const API_ERROR_PARAM_KEY_RE = /^[a-z][a-zA-Z0-9_]{0,31}$/
export const API_ERROR_MAX_PARAMS = 6
export const API_ERROR_MAX_PARAM_STRING_LEN = 64

export const ApiErrorParamValueSchema = z.union([
  z.string().max(API_ERROR_MAX_PARAM_STRING_LEN),
  z.number(),
  z.boolean(),
])
export const ApiErrorParamsSchema = z
  .record(z.string().regex(API_ERROR_PARAM_KEY_RE), ApiErrorParamValueSchema)
  .refine((rec) => Object.keys(rec).length <= API_ERROR_MAX_PARAMS, "Too many error params")
export type ApiErrorParamValue = z.infer<typeof ApiErrorParamValueSchema>
export type ApiErrorParams = z.infer<typeof ApiErrorParamsSchema>

export const CommunityReadErrorSchema = z.object({
  contractVersion: z.literal(COMMUNITY_RESOURCE_CONTRACT_VERSION),
  error: z.object({
    code: z.enum([
      "invalid_input",
      "invalid_reply_target",
      "unauthenticated",
      "not_found",
      "not_allowed",
      "blocked",
      "idempotency_conflict",
      "rate_limited",
      "temporarily_unavailable",
    ]),
    message: z.string(),
    retryable: z.boolean(),
    details: z.array(z.string()).optional(),
    domainCode: z.string().min(2).max(64).regex(API_ERROR_DOMAIN_CODE_RE).optional(),
    params: ApiErrorParamsSchema.optional(),
  }),
})
export type CommunityReadError = z.infer<typeof CommunityReadErrorSchema>

const resourceReadSchemas = {
  channel: CommunityChannelReadSchema, messages: CommunityMessagesReadSchema,
  members: CommunityMembersReadSchema, threads: CommunityThreadsReadSchema, readAdvance: CommunityReadAdvanceSchema, error: CommunityReadErrorSchema,
}

export function communityReadSchemas(contract: number = COMMUNITY_RESOURCE_CONTRACT_VERSION) {
  if (contract !== COMMUNITY_RESOURCE_CONTRACT_VERSION) throw new Error("Community resource protocol mismatch")
  return resourceReadSchemas
}

export type CommunityServerResource = z.infer<typeof CommunityServerResourceSchema>
export type CommunityCategoryResource = z.infer<typeof CommunityCategoryResourceSchema>
export type CommunityChannelResource = z.infer<typeof CommunityChannelResourceSchema>
export type CommunityChannelIdentity = z.infer<typeof CommunityChannelIdentitySchema>
export type CommunityMessageResource = z.infer<typeof CommunityMessageResourceSchema>
export type CommunityMessagePosition = z.infer<typeof CommunityMessagePositionSchema>
export type CommunityMemberRelation = z.infer<typeof CommunityMemberRelationSchema>
export type CommunityReadStateResource = z.infer<typeof CommunityReadStateResourceSchema>
export type CommunityAccessDecision = z.infer<typeof CommunityAccessDecisionSchema>
export type CommunityResourceProfile = z.infer<typeof CommunityResourceProfileSchema>
export type CommunityMessageAttachment = z.infer<typeof CommunityMessageAttachmentSchema>
export type CommunityMessageRead = z.infer<typeof CommunityMessageReadSchema>
export type CommunityMessagePostedReply = z.infer<typeof CommunityMessagePostedReplySchema>
export type CommunityMessagePosted = z.infer<typeof CommunityMessagePostedSchema>
export type CommunityMessageResources = z.infer<typeof CommunityMessageResourcesSchema>
export type CommunityMessagesRead = z.infer<typeof CommunityMessagesReadSchema>
export type CommunityConversationEntryRead = z.infer<typeof CommunityConversationEntryReadSchema>
export type CommunityThreadsRead = z.infer<typeof CommunityThreadsReadSchema>
export type CommunityMembersRead = z.infer<typeof CommunityMembersReadSchema>
export type CommunityResolvedChannelRef = z.infer<typeof CommunityResolvedChannelRefSchema>
export type CommunityMessageRefs = z.infer<typeof CommunityMessageRefsSchema>
export type CommunityMessageSurfaceReceipt = CommunityMessagesRead["surfaceReceipt"]

const StoredCommunityChannelResourceSchema = CommunityChannelResourceSchema.strip().extend({ archived: storedArchivedSchema })

export function communityChannelResourceFromStorage(value: unknown): CommunityChannelResource {
  return StoredCommunityChannelResourceSchema.parse(value)
}

export {
  asciiNoCase,
  buildSinceResponse,
  groupAttachmentsWithUrls,
  parseChannelRefDestination,
  parseCommunityMessageWindow,
  parsePositiveSeqParam,
  type GroupableAttachmentRow,
} from "./message-window-helpers"
