import { z } from "zod"
import { MAX_GROUP_DM_MEMBERS } from "../constants/community"
import { CommunityChannelResourceSchema, CommunityMemberRelationSchema, CommunityMessageResourceSchema, CommunityResourceProfileSchema } from "./resources"

export const CommunityDmReadItemSchema = z.object({
  id: CommunityChannelResourceSchema.shape.id,
  userId: CommunityResourceProfileSchema.shape.id,
  channel: CommunityChannelResourceSchema,
  profile: CommunityResourceProfileSchema,
  memberships: z.array(CommunityMemberRelationSchema).length(2),
  preview: z.string(),
  activityAt: CommunityChannelResourceSchema.shape.createdAt,
  pinnedAt: z.string().nullable().optional(),
  unread: z.boolean(),
  lastUnreadSeq: CommunityMessageResourceSchema.shape.seq.optional(),
  hasSidechats: z.boolean().optional(),
}).superRefine((dm, ctx) => {
  const users = new Set(dm.memberships.map(row => row.userId))
  if (dm.channel.id !== dm.id || dm.channel.type !== "dm" || dm.channel.serverId !== null || dm.channel.categoryId !== null || dm.channel.parentChannelId !== null || dm.channel.parentMessageId !== null
    || dm.profile.id !== dm.userId || users.size !== 2 || !users.has(dm.userId)
    || dm.memberships.some(row => row.channelId !== dm.id || row.relation !== "access")
    || dm.unread !== (dm.lastUnreadSeq !== undefined)) {
    ctx.addIssue({ code: "custom", message: "DM resource scope mismatch" })
  }
})

export const CommunityGroupDmReadItemSchema = z.object({
  kind: z.literal("group_dm"),
  id: CommunityChannelResourceSchema.shape.id,
  channel: CommunityChannelResourceSchema,
  name: z.string().nullable(),
  creatorId: CommunityChannelResourceSchema.shape.creatorId,
  memberCount: z.number().int().min(1).max(MAX_GROUP_DM_MEMBERS),
  memberPreviews: z.array(CommunityResourceProfileSchema).max(4),
  preview: z.string(),
  activityAt: CommunityChannelResourceSchema.shape.createdAt,
  pinnedAt: z.string().nullable().optional(),
  unread: z.boolean(),
  lastUnreadSeq: CommunityMessageResourceSchema.shape.seq.optional(),
}).superRefine((group, ctx) => {
  if (
    group.channel.id !== group.id
    || group.channel.type !== "group_dm"
    || group.channel.serverId !== null
    || group.channel.categoryId !== null
    || group.channel.parentChannelId !== null
    || group.channel.parentMessageId !== null
    || group.name !== group.channel.name
    || group.creatorId !== group.channel.creatorId
    || group.unread !== (group.lastUnreadSeq !== undefined)
  ) {
    ctx.addIssue({ code: "custom", message: "Group DM resource scope mismatch" })
  }
})

export const CommunityDmConversationItemSchema = z.union([
  CommunityDmReadItemSchema,
  CommunityGroupDmReadItemSchema,
])

export const CommunityDmsReadSchema = z.object({
  conversations: z.array(CommunityDmConversationItemSchema),
}).superRefine((value, ctx) => {
  if (new Set(value.conversations.map(row => row.id)).size !== value.conversations.length) {
    ctx.addIssue({ code: "custom", message: "Duplicate DM resource identity" })
  }
})

export type CommunityDmReadItem = z.infer<typeof CommunityDmReadItemSchema>
export type CommunityGroupDmReadItem = z.infer<typeof CommunityGroupDmReadItemSchema>
export type CommunityDmConversationItem = z.infer<typeof CommunityDmConversationItemSchema>
export type CommunityDmsRead = z.infer<typeof CommunityDmsReadSchema>

export function isGroupDmConversationItem(
  item: CommunityDmConversationItem,
): item is CommunityGroupDmReadItem {
  return "kind" in item && item.kind === "group_dm"
}

export function parseCommunityDmsRead(value: unknown, viewerId: string): CommunityDmsRead {
  const result = CommunityDmsReadSchema.parse(value)
  for (const item of result.conversations) {
    if (isGroupDmConversationItem(item)) continue
    if (item.userId === viewerId || !item.memberships.some(row => row.userId === viewerId)) {
      throw new Error("DM resource viewer mismatch")
    }
  }
  return result
}
