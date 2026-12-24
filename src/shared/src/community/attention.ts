import { z } from "zod"
import {
  CommunityReadStateResourceSchema, CommunityResourceBundleSchema, CommunityServerResourceSchema,
  CommunityChannelResourceSchema, CommunityMessageResourceSchema, CommunityResourceProfileSchema,
} from "./resources"
import { WorkThreadStatusSchema } from "./work-threads"

const id = z.string().min(1)

export const AttentionScopeSchema = z.strictObject({
  scopeId: id,
  channelId: id,
  kind: z.literal("work_thread").optional(),
  serverId: id.nullable().optional(),
  parentChannelId: id.nullable().optional(),
  ordinaryUnread: z.boolean(),
  passiveUnread: z.boolean().optional(),
  needsInput: z.boolean().optional(),
  lastUnreadSeq: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative().optional(),
  lastAttentionSeq: z.number().int().nonnegative().nullable().optional(),
  attentionCount: z.number().int().nonnegative(),
})

export const AttentionItemSchema = z.strictObject({
  id,
  kind: z.enum(["mention", "reply", "friend_request", "forum_post", "question"]),
  sourceId: id,
  scopeId: id.nullable().optional(),
  messageId: id.nullable().optional(),
  actorUserId: id.nullable().optional(),
  createdAt: z.string(),
  childChannelId: id.optional(),
  openerSeq: z.number().int().nonnegative().optional(),
  readTarget: z.strictObject({
    channelId: id,
    seq: z.number().int().nonnegative(),
  }).optional(),
}).superRefine((item, ctx) => {
  if (item.kind === "friend_request") {
    if (!item.actorUserId || item.scopeId != null || item.messageId != null) {
      ctx.addIssue({ code: "custom", message: "friend request cannot reference a scope or message" })
    }
    if (item.childChannelId || item.openerSeq !== undefined || item.readTarget) {
      ctx.addIssue({ code: "custom", message: "friend request cannot carry forum presentation refs" })
    }
    return
  }
  if (!item.scopeId || !item.messageId) {
    ctx.addIssue({ code: "custom", message: "message attention requires scope and message refs" })
  }
  if (item.kind === "forum_post") {
    if (
      item.actorUserId != null
      || !item.childChannelId
      || item.openerSeq === undefined
      || !item.readTarget
      || item.sourceId !== item.childChannelId
      || item.readTarget.seq !== item.openerSeq
    ) {
      ctx.addIssue({ code: "custom", message: "forum post requires exact child, opener, and read-target refs" })
    }
    return
  }
  if (!item.actorUserId) {
    ctx.addIssue({ code: "custom", message: "message attention requires an actor" })
  }
  if (item.childChannelId || item.openerSeq !== undefined || item.readTarget) {
    ctx.addIssue({ code: "custom", message: "message attention cannot carry forum presentation refs" })
  }
})

export const AttentionIncludedServerSchema = CommunityServerResourceSchema.pick({ id: true, name: true, discriminator: true })

export const AttentionIncludedChannelSchema = CommunityChannelResourceSchema.pick({
  id: true, serverId: true, name: true, type: true, parentChannelId: true, parentMessageId: true,
  creatorId: true, archived: true, lastMessageAt: true,
}).extend({
  serverId: CommunityChannelResourceSchema.shape.serverId,
  name: CommunityChannelResourceSchema.shape.name.unwrap(),
  type: CommunityChannelResourceSchema.shape.type.extract(["text", "forum", "thread"]),
  openerSeq: z.number().int().nonnegative().optional(),
  openerUnread: z.boolean().optional(),
})

export const AttentionIncludedDmSchema = z.strictObject({
  id,
  userId: id,
  ...CommunityResourceProfileSchema.pick({ name: true, discriminator: true, avatar: true, avatarVersion: true }).shape,
  lastMessageAt: z.string(),
  lastUnreadSeq: z.number().int().nonnegative(),
})

export const AttentionIncludedGroupDmSchema = z.strictObject({
  id,
  name: z.string().nullable(),
  creatorId: id.nullable(),
  memberCount: z.number().int().nonnegative(),
  memberPreviewIds: z.array(id).max(4),
  lastMessageAt: z.string(),
  lastUnreadSeq: z.number().int().nonnegative(),
})

export const AttentionIncludedWorkThreadPendingInputSchema = z.strictObject({
  requestId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  kind: z.enum(["approval", "question", "plan"]),
  title: z.string().min(1).max(200),
})

export const AttentionIncludedWorkThreadSchema = z.strictObject({
  channelId: id,
  projectId: id.nullable(),
  machineId: id.nullable(),
  title: z.string(),
  status: WorkThreadStatusSchema,
  lastMessageAt: z.string().nullable(),
  lastUnreadSeq: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  pendingInput: AttentionIncludedWorkThreadPendingInputSchema.nullable(),
})

export const AttentionIncludedProfileSchema = z.strictObject({
  userId: CommunityResourceProfileSchema.shape.id,
  ...CommunityResourceProfileSchema.pick({ name: true, discriminator: true, avatar: true, avatarVersion: true }).shape,
  discriminator: CommunityResourceProfileSchema.shape.discriminator,
  avatar: CommunityResourceProfileSchema.shape.avatar,
})

export const AttentionIncludedMessageSchema = CommunityMessageResourceSchema.pick({
  id: true, channelId: true, type: true, authorId: true, authorName: true, seq: true, createdAt: true, content: true,
}).partial({ authorId: true })

export const AttentionIncludedSchema = z.strictObject({
  servers: z.array(AttentionIncludedServerSchema),
  channels: z.array(AttentionIncludedChannelSchema),
  dms: z.array(AttentionIncludedDmSchema),
  groupDms: z.array(AttentionIncludedGroupDmSchema).optional(),
  workThreads: z.array(AttentionIncludedWorkThreadSchema).optional(),
  profiles: z.array(AttentionIncludedProfileSchema),
  messages: z.array(AttentionIncludedMessageSchema),
})

export const AccountAttentionProjectionSchema = z.strictObject({
  scopes: z.array(AttentionScopeSchema),
  items: z.array(AttentionItemSchema),
  limit: z.number().int().positive(),
  truncated: z.boolean(),
  todosTruncated: z.boolean().optional(),
  included: AttentionIncludedSchema,
})

export const CommunityReadStateSnapshotSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  readStates: z.array(CommunityReadStateResourceSchema),
  mode: z.enum(["full", "delta"]).optional(),
})

export const AccountAttentionSnapshotSchema = AccountAttentionProjectionSchema.extend({
  resources: CommunityResourceBundleSchema,
  readState: CommunityReadStateSnapshotSchema.optional(),
}).superRefine((snapshot, ctx) => {
  const resources = snapshot.resources
  const groupDms = snapshot.included.groupDms ?? []
  const workThreads = snapshot.included.workThreads ?? []
  const resourceServerIds = new Set(resources.servers.map((row) => row.id))
  const resourceChannelIds = new Set(resources.channels.map((row) => row.id))
  const resourceWorkThreadChannelIds = new Set(
    resources.channels.filter((row) => row.type === "work_thread").map((row) => row.id),
  )
  const resourceProfileIds = new Set(resources.profiles.map((row) => row.id))
  const resourceMessageChannelById = new Map(resources.messages.map((row) => [row.id, row.channelId]))
  if (snapshot.included.servers.some(summary => !resourceServerIds.has(summary.id))
    || [...snapshot.included.channels, ...snapshot.included.dms, ...groupDms].some(summary => !resourceChannelIds.has(summary.id))
    || workThreads.some(summary => !resourceWorkThreadChannelIds.has(summary.channelId))
    || snapshot.included.profiles.some(summary => !resourceProfileIds.has(summary.userId))
    || snapshot.included.messages.some(summary => resourceMessageChannelById.get(summary.id) !== summary.channelId)
    || resources.memberships.some(row => row.userId !== resources.viewerId || row.relation !== "access" || !resourceChannelIds.has(row.channelId))
    || resources.serverMemberships.some(row => row.userId !== resources.viewerId || !resourceServerIds.has(row.serverId))) ctx.addIssue({ code: "custom", message: "Attention resource closure mismatch" })
  const scopeById = new Map<string, AttentionScope>()
  for (const scope of snapshot.scopes) {
    if (scopeById.has(scope.scopeId)) {
      ctx.addIssue({ code: "custom", message: `duplicate attention scope: ${scope.scopeId}` })
    } else {
      scopeById.set(scope.scopeId, scope)
    }
  }
  const itemIds = new Set<string>()
  const serverById = new Map(snapshot.included.servers.map((server) => [server.id, server]))
  const channelById = new Map(snapshot.included.channels.map((channel) => [channel.id, channel]))
  const dmById = new Map(snapshot.included.dms.map((dm) => [dm.id, dm]))
  const groupDmById = new Map(groupDms.map((group) => [group.id, group]))
  const workThreadById = new Map(workThreads.map((thread) => [thread.channelId, thread]))
  const profileById = new Map(snapshot.included.profiles.map((profile) => [profile.userId, profile]))
  const messageById = new Map(snapshot.included.messages.map((message) => [message.id, message]))
  const rejectDuplicates = (values: string[], kind: string) => {
    const seen = new Set<string>()
    for (const value of values) {
      if (seen.has(value)) ctx.addIssue({ code: "custom", message: `duplicate included ${kind}: ${value}` })
      seen.add(value)
    }
  }
  rejectDuplicates(snapshot.included.servers.map((server) => server.id), "server")
  rejectDuplicates(snapshot.included.channels.map((channel) => channel.id), "channel")
  rejectDuplicates(snapshot.included.dms.map((dm) => dm.id), "dm")
  rejectDuplicates(groupDms.map((group) => group.id), "group_dm")
  rejectDuplicates(workThreads.map((thread) => thread.channelId), "work_thread")
  rejectDuplicates(snapshot.included.profiles.map((profile) => profile.userId), "profile")
  rejectDuplicates(snapshot.included.messages.map((message) => message.id), "message")
  for (const group of groupDms) {
    if (dmById.has(group.id)) {
      ctx.addIssue({ code: "custom", message: `duplicate included direct conversation: ${group.id}` })
    }
    if (group.memberPreviewIds.some((memberId) => !profileById.has(memberId))) {
      ctx.addIssue({ code: "custom", message: `included group DM references missing preview profile: ${group.id}` })
    }
  }
  for (const thread of workThreads) {
    if (dmById.has(thread.channelId) || groupDmById.has(thread.channelId) || channelById.has(thread.channelId)) {
      ctx.addIssue({ code: "custom", message: `duplicate included work thread channel: ${thread.channelId}` })
    }
  }
  for (const channel of snapshot.included.channels) {
    if (channel.serverId === null) {
      if (
        channel.type !== "thread"
        || !channel.parentChannelId
        || (!groupDmById.has(channel.parentChannelId) && !dmById.has(channel.parentChannelId))
      ) {
        ctx.addIssue({ code: "custom", message: `included direct side thread references missing parent: ${channel.id}` })
      }
    }
  }
  for (const scope of snapshot.scopes) {
    if (scope.kind === "work_thread") {
      const workThread = workThreadById.get(scope.channelId)
      if (
        scope.serverId != null
        || scope.parentChannelId != null
        || !workThread
        || (scope.needsInput === true && workThread.status !== "waiting_input")
      ) {
        ctx.addIssue({ code: "custom", message: `attention scope references missing work thread owner: ${scope.scopeId}` })
      }
      continue
    }
    if (scope.needsInput) {
      ctx.addIssue({ code: "custom", message: `non-work-thread attention scope cannot set needsInput: ${scope.scopeId}` })
    }
    if (scope.serverId) {
      const channel = channelById.get(scope.channelId)
      if (!serverById.has(scope.serverId) || !channel || channel.serverId !== scope.serverId) {
        ctx.addIssue({ code: "custom", message: `attention scope references missing owner: ${scope.scopeId}` })
        continue
      }
      if (scope.parentChannelId) {
        const parent = channelById.get(scope.parentChannelId)
        const opener = channel.parentMessageId
          ? messageById.get(channel.parentMessageId)
          : undefined
        if (
          channel.parentChannelId !== scope.parentChannelId
          || !parent
          || parent.serverId !== scope.serverId
          || !opener
          || opener.channelId !== parent.id
          || channel.openerSeq !== opener.seq
          || channel.openerUnread === undefined
        ) {
          ctx.addIssue({ code: "custom", message: `attention scope references missing parent: ${scope.scopeId}` })
        }
      } else if (channel.parentChannelId !== null) {
        ctx.addIssue({ code: "custom", message: `attention scope parent mismatch: ${scope.scopeId}` })
      }
    } else if (scope.parentChannelId) {
      const channel = channelById.get(scope.channelId)
      const parentGroup = groupDmById.get(scope.parentChannelId)
      const parentDm = dmById.get(scope.parentChannelId)
      const opener = channel?.parentMessageId
        ? messageById.get(channel.parentMessageId)
        : undefined
      const parentValid = parentGroup
        ? !parentGroup.memberPreviewIds.some((memberId) => !profileById.has(memberId))
        : parentDm
          ? profileById.has(parentDm.userId)
          : false
      const parentId = parentGroup?.id ?? parentDm?.id
      if (
        !channel
        || channel.serverId !== null
        || channel.type !== "thread"
        || channel.parentChannelId !== scope.parentChannelId
        || !parentValid
        || !opener
        || opener.channelId !== parentId
        || channel.openerSeq !== opener.seq
        || channel.openerUnread === undefined
      ) {
        ctx.addIssue({ code: "custom", message: `attention scope references missing parent: ${scope.scopeId}` })
      }
    } else {
      const dm = dmById.get(scope.channelId)
      const groupDm = groupDmById.get(scope.channelId)
      if (dm) {
        if (!profileById.has(dm.userId)) {
          ctx.addIssue({ code: "custom", message: `attention scope references missing DM owner: ${scope.scopeId}` })
        }
      } else if (groupDm) {
        if (groupDm.memberPreviewIds.some((memberId) => !profileById.has(memberId))) {
          ctx.addIssue({ code: "custom", message: `attention scope references missing group DM owner: ${scope.scopeId}` })
        }
      } else {
        ctx.addIssue({ code: "custom", message: `attention scope references missing DM owner: ${scope.scopeId}` })
      }
    }
  }
  for (const item of snapshot.items) {
    if (itemIds.has(item.id)) {
      ctx.addIssue({ code: "custom", message: `duplicate attention item: ${item.id}` })
    }
    itemIds.add(item.id)
    if (item.kind !== "question" && item.scopeId && !scopeById.has(item.scopeId)) {
      ctx.addIssue({ code: "custom", message: `attention item references missing scope: ${item.scopeId}` })
    }
    if (item.kind === "friend_request") {
      if (!item.actorUserId || !profileById.has(item.actorUserId)) {
        ctx.addIssue({ code: "custom", message: `friend request references missing profile: ${item.id}` })
      }
      continue
    }
    if (item.kind === "question") {
      const message = item.messageId ? messageById.get(item.messageId) : undefined
      const channel = item.scopeId ? channelById.get(item.scopeId) : undefined
      const dm = item.scopeId ? dmById.get(item.scopeId) : undefined
      const groupDm = item.scopeId ? groupDmById.get(item.scopeId) : undefined
      const ownerValid = Boolean(
        (channel && channel.serverId !== null && serverById.has(channel.serverId))
        || (
          channel
          && channel.serverId === null
          && channel.type === "thread"
          && channel.parentChannelId !== null
          && (() => {
            const parentGroup = groupDmById.get(channel.parentChannelId)
            if (parentGroup) {
              return parentGroup.memberPreviewIds.every((memberId) => profileById.has(memberId))
            }
            const parentDm = dmById.get(channel.parentChannelId)
            return Boolean(parentDm && profileById.has(parentDm.userId))
          })()
        )
        || (dm && profileById.has(dm.userId))
        || (groupDm && groupDm.memberPreviewIds.every((memberId) => profileById.has(memberId))),
      )
      if (
        !item.scopeId
        || !message
        || message.channelId !== item.scopeId
        || !item.actorUserId
        || !profileById.has(item.actorUserId)
        || !ownerValid
      ) {
        ctx.addIssue({ code: "custom", message: `question attention references incomplete owners: ${item.id}` })
      }
      continue
    }
    const scope = item.scopeId ? scopeById.get(item.scopeId) : undefined
    const message = item.messageId ? messageById.get(item.messageId) : undefined
    if (!scope || !message) {
      ctx.addIssue({ code: "custom", message: `attention item references missing message: ${item.id}` })
      continue
    }
    if (item.kind === "forum_post") {
      const parent = channelById.get(scope.channelId)
      const child = item.childChannelId ? channelById.get(item.childChannelId) : undefined
      if (
        !scope.serverId
        || parent?.type !== "forum"
        || child?.type !== "thread"
        || child.parentChannelId !== parent.id
        || child.parentMessageId !== message.id
        || message.channelId !== parent.id
        || message.seq !== item.openerSeq
        || item.readTarget?.channelId !== parent.id
      ) {
        ctx.addIssue({ code: "custom", message: `forum post references incomplete presentation owners: ${item.id}` })
      }
      continue
    }
    if (
      message.channelId !== scope.channelId
      || !item.actorUserId
      || !profileById.has(item.actorUserId)
    ) {
      ctx.addIssue({ code: "custom", message: `message attention references incomplete owners: ${item.id}` })
    }
  }
})

export type AttentionScope = z.infer<typeof AttentionScopeSchema>
export type AttentionItem = z.infer<typeof AttentionItemSchema>
export type AttentionIncludedWorkThreadPendingInput = z.infer<typeof AttentionIncludedWorkThreadPendingInputSchema>
export type AttentionIncludedWorkThread = z.infer<typeof AttentionIncludedWorkThreadSchema>
export type CommunityReadStateSnapshot = z.infer<typeof CommunityReadStateSnapshotSchema>
export type AccountAttentionProjection = z.infer<typeof AccountAttentionProjectionSchema>
export type AccountAttentionSnapshot = z.infer<typeof AccountAttentionSnapshotSchema>
