import { z } from "zod"
import {
  MAX_CATEGORY_NAME_LENGTH,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_CHANNEL_TOPIC_LENGTH,
  MAX_SERVER_DESCRIPTION_LENGTH,
  MAX_SERVER_NAME_LENGTH,
} from "../constants/community"
import { parseNameAndTag } from "../lib/discriminator"
import { slugify } from "../lib/slugify"

export const SERVER_SETUP_MAX_CATEGORIES = 10
export const SERVER_SETUP_MAX_CHANNELS = 30
export const SERVER_SETUP_MAX_MEMBERS = 20
export const SERVER_SETUP_BODY_MAX_BYTES = 64 * 1024
export const SERVER_SETUP_REASON_MAX = 500

const botHandle = z.string().trim().min(1).max(128).transform((value) => (value.startsWith("@") ? value.slice(1) : value))
  .refine((value) => Boolean(parseNameAndTag(value)), "Use a full handle in name#NNNN format")

export const ServerSetupChannelInputSchema = z.strictObject({
  name: z.string().trim().min(1, "Channel name is required").max(MAX_CHANNEL_NAME_LENGTH)
    .refine((value) => Boolean(slugify(value)), "Channel name must contain letters or numbers"),
  type: z.enum(["text", "forum"]).default("text"),
  topic: z.string().trim().max(MAX_CHANNEL_TOPIC_LENGTH).optional(),
  members: z.array(botHandle).max(SERVER_SETUP_MAX_MEMBERS).optional(),
})

export const ServerSetupCategoryInputSchema = z.strictObject({
  name: z.string().trim().min(1, "Category name is required").max(MAX_CATEGORY_NAME_LENGTH),
  private: z.boolean().default(false),
  channels: z.array(ServerSetupChannelInputSchema).min(1, "Each category needs at least one channel").max(SERVER_SETUP_MAX_CHANNELS),
})

export const ServerSetupProposalSchema = z.strictObject({
  name: z.string().trim().min(1, "Server name is required").max(MAX_SERVER_NAME_LENGTH)
    .refine((value) => Boolean(slugify(value)), "Server name must contain letters or numbers"),
  description: z.string().trim().max(MAX_SERVER_DESCRIPTION_LENGTH).optional(),
  reason: z.string().trim().min(1, "Reason is required").max(SERVER_SETUP_REASON_MAX),
  bots: z.array(botHandle).max(SERVER_SETUP_MAX_MEMBERS).optional(),
  categories: z.array(ServerSetupCategoryInputSchema).max(SERVER_SETUP_MAX_CATEGORIES).optional(),
  channels: z.array(ServerSetupChannelInputSchema).max(SERVER_SETUP_MAX_CHANNELS).optional(),
}).superRefine((value, ctx) => {
  const flatCount = value.channels?.length ?? 0
  const catCount = (value.categories ?? []).reduce((sum, category) => sum + category.channels.length, 0)
  if (flatCount + catCount > SERVER_SETUP_MAX_CHANNELS) {
    ctx.addIssue({
      code: "custom",
      path: ["channels"],
      message: `A server setup can include at most ${SERVER_SETUP_MAX_CHANNELS} channels`,
    })
  }
})

export const ServerSetupSubmitSchema = ServerSetupProposalSchema.extend({
  requestId: z.string().trim().min(1).max(128),
  targetChannelId: z.string().trim().min(1).max(128).optional(),
})

export const ServerSetupMemberPreviewSchema = z.strictObject({
  userId: z.string().min(1),
  name: z.string(),
  discriminator: z.string(),
  image: z.string().nullable().optional(),
  avatarVersion: z.number().int().nonnegative().optional(),
  isBot: z.boolean(),
  isOwner: z.boolean().optional(),
})

export const ServerSetupStoredChannelSchema = z.strictObject({
  name: z.string().min(1),
  type: z.enum(["text", "forum"]),
  topic: z.string().optional(),
  memberIds: z.array(z.string().min(1)).optional(),
})

export const ServerSetupStoredCategorySchema = z.strictObject({
  name: z.string().min(1),
  private: z.boolean(),
  channels: z.array(ServerSetupStoredChannelSchema).min(1),
})

export const ServerSetupStoredSpecSchema = z.strictObject({
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string(),
  reason: z.string().min(1),
  members: z.array(ServerSetupMemberPreviewSchema).min(1),
  categories: z.array(ServerSetupStoredCategorySchema).min(1),
})

export const ServerSetupCreatedChannelSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(["text", "forum"]),
  ref: z.string().min(1),
  visibility: z.enum(["public", "private"]),
})

export const ServerSetupCreatedResultSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  discriminator: z.string(),
  handle: z.string().min(1),
  defaultChannelId: z.string().min(1),
  channels: z.array(ServerSetupCreatedChannelSchema),
})

export const ServerSetupPayloadSchema = z.strictObject({
  requestId: z.string().min(1),
  status: z.enum(["pending", "approved", "declined"]),
  requesterId: z.string().min(1),
  ownerUserId: z.string().min(1),
  createdAt: z.string().min(1),
  resolvedAt: z.string().nullable(),
  name: z.string().min(1),
  description: z.string(),
  reason: z.string().min(1),
  members: z.array(ServerSetupMemberPreviewSchema).min(1),
  createdServer: ServerSetupCreatedResultSchema.nullable().optional(),
})

export const ServerSetupDecisionSchema = z.strictObject({
  decision: z.enum(["approve", "decline"]),
})

export type ServerSetupChannelInput = z.infer<typeof ServerSetupChannelInputSchema>
export type ServerSetupCategoryInput = z.infer<typeof ServerSetupCategoryInputSchema>
export type ServerSetupProposal = z.infer<typeof ServerSetupProposalSchema>
export type ServerSetupSubmit = z.infer<typeof ServerSetupSubmitSchema>
export type ServerSetupMemberPreview = z.infer<typeof ServerSetupMemberPreviewSchema>
export type ServerSetupStoredSpec = z.infer<typeof ServerSetupStoredSpecSchema>
export type ServerSetupCreatedChannel = z.infer<typeof ServerSetupCreatedChannelSchema>
export type ServerSetupCreatedResult = z.infer<typeof ServerSetupCreatedResultSchema>
export type ServerSetupPayload = z.infer<typeof ServerSetupPayloadSchema>

export class ServerSetupError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public details: Record<string, unknown> = {},
  ) {
    super(message)
  }
}
