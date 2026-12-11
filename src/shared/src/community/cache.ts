import { z } from "zod"
import { serverRailEntrySchema } from "./server-rail"
import { AttentionScopeSchema, AttentionItemSchema } from "./attention"
import { CommunityServerMembershipResourceSchema, CommunityServerResourceSchema, CommunityCategoryResourceSchema, CommunityChannelResourceSchema, CommunityMessageResourceSchema, CommunityReadStateResourceSchema, CommunityChannelMembershipResourceSchema, CommunityResourceProfileSchema } from "./resources"

const nullableString = z.string().nullable()
const optionalNullableString = nullableString.optional()

export const serverSchema = z.strictObject(CommunityServerResourceSchema.shape)
export const categorySchema = z.strictObject({ ...CommunityCategoryResourceSchema.shape, pending: z.boolean() })

export const channelLocalSchema = z.strictObject({
  muted: z.boolean(),
  tags: z.array(z.string()),
  pending: z.boolean(),
  openerSeq: z.number().int().nonnegative().optional(),
  openerUnread: z.boolean().optional(),
  preview: z.string().optional(),
  firstMessageId: z.string().min(1).nullable().optional(),
  participantCount: z.number().int().nonnegative().optional(),
  memberCount: z.number().int().nonnegative().optional(),
  memberPreviewIds: z.array(z.string().min(1)).max(4).optional(),
  pinnedAt: optionalNullableString,
})

export const channelSchema = z.strictObject({ ...CommunityChannelResourceSchema.shape, ...channelLocalSchema.shape })

export const serverMembershipSchema = z.strictObject({
  ...CommunityServerMembershipResourceSchema.shape,
  id: z.string().min(1), nickname: optionalNullableString, joinedAt: z.string().optional(), viewer: z.boolean(),
})

export const channelMembershipSchema = z.strictObject({
  ...CommunityChannelMembershipResourceSchema.shape,
  id: z.string().min(1),
  addedBy: z.string().min(1).nullable().optional(),
  addedAt: z.string().optional(),
})

export const profileSchema = z.strictObject({ ...CommunityResourceProfileSchema.shape, presence: z.enum(["online", "offline"]).optional() })
export const messageSchema = z.strictObject(CommunityMessageResourceSchema.shape)

export const readStateSchema = z.strictObject({ ...CommunityReadStateResourceSchema.shape, observedRevision: z.number().int().nonnegative().optional() })

export const friendshipSchema = z.strictObject({
  id: z.string().min(1),
  userId: z.string().min(1),
  kind: z.enum(["accepted", "incoming", "outgoing", "blocked"]),
  sub: z.string().optional(),
  needsOwnerApproval: optionalNullableString,
})

export const readStateClockSchema = z.strictObject({
  id: z.literal("account"),
  revision: z.number().int().nonnegative(),
})

export const folderSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
})

export const serverRailSchema = z.strictObject({
  id: z.literal("account"),
  entries: z.array(serverRailEntrySchema),
})

export const folderItemSchema = z.strictObject({
  id: z.string().min(1),
  folderId: z.string().min(1),
  serverId: z.string().min(1),
  position: z.number(),
})

export const notificationSettingSchema = z.strictObject({
  id: z.string().min(1),
  serverId: optionalNullableString,
  channelId: optionalNullableString,
  level: z.string(),
}).superRefine((row, ctx) => {
  if (Boolean(row.serverId) === Boolean(row.channelId)) {
    ctx.addIssue({
      code: "custom",
      message: "notification setting requires exactly one target",
    })
  }
})

export const communityCollectionSchemas = {
  servers: serverSchema,
  categories: categorySchema,
  channels: channelSchema,
  serverMemberships: serverMembershipSchema,
  channelMemberships: channelMembershipSchema,
  profiles: profileSchema,
  messages: messageSchema,
  friendships: friendshipSchema,
  readStates: readStateSchema,
  readStateClock: readStateClockSchema,
  attentionScopes: AttentionScopeSchema,
  attentionItems: AttentionItemSchema,
  serverRail: serverRailSchema,
  folders: folderSchema,
  folderItems: folderItemSchema,
  notificationSettings: notificationSettingSchema,
} as const

export type CommunityCollectionName = keyof typeof communityCollectionSchemas
export type CommunityCollectionRows = { [N in CommunityCollectionName]: z.output<typeof communityCollectionSchemas[N]> }
export type ServerRow = z.infer<typeof serverSchema>
export type CategoryRow = z.infer<typeof categorySchema>
export type ChannelRow = z.infer<typeof channelSchema>
export type ServerMembershipRow = z.infer<typeof serverMembershipSchema>
export type ChannelMembershipRow = z.infer<typeof channelMembershipSchema>
export type ProfileRow = z.infer<typeof profileSchema>
export type MessageRow = z.infer<typeof messageSchema>
export type FriendshipRow = z.infer<typeof friendshipSchema>
export type ReadStateRow = z.infer<typeof readStateSchema>
export type ReadStateClockRow = z.infer<typeof readStateClockSchema>
export type AttentionScopeRow = z.infer<typeof AttentionScopeSchema>
export type AttentionItemRow = z.infer<typeof AttentionItemSchema>
export type FolderRow = z.infer<typeof folderSchema>
export type FolderItemRow = z.infer<typeof folderItemSchema>
export type NotificationSettingRow = z.infer<typeof notificationSettingSchema>
