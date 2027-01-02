import { z } from "zod"
import {
  EMAIL_FOLDER_MAX_LENGTH,
  EmailOutboundPolicySchema,
  EmailReadScopeSchema,
  SafeEmailHeaderStringSchema,
  StrictEmailAddressSchema,
} from "../contracts/email-send-approval-embed"
import {
  BOT_IM_FEISHU_REGIONS,
  BOT_TRIGGER_CATEGORIES,
  BOT_TRIGGER_CONNECTION_STATUSES,
  BOT_TRIGGER_TRANSPORTS,
  BOT_WEBHOOK_PROVIDERS,
} from "./bot-webhook-providers"
import {
  BotWebhookCoalesceSchema,
  BotWebhookPayloadFilterSchema,
} from "./bot-webhook-payload-filter"
import { BotImAccessPolicySchema } from "../contracts/im-enums"

import { OwnerApprovalStatusSchema } from "./owner-approval"

const BotTriggerCategorySchema = z.enum(BOT_TRIGGER_CATEGORIES)
const BotTriggerTransportSchema = z.enum(BOT_TRIGGER_TRANSPORTS)
const BotWebhookProviderSchema = z.enum(BOT_WEBHOOK_PROVIDERS)
const BotTriggerConnectionStatusSchema = z.enum(BOT_TRIGGER_CONNECTION_STATUSES)
const BotImFeishuRegionSchema = z.enum(BOT_IM_FEISHU_REGIONS)

export const BOT_TRIGGER_REQUEST_ACTIONS = [
  "create",
  "update",
  "delete",
  "allow_sender",
] as const
export const BotTriggerRequestActionSchema = z.enum(BOT_TRIGGER_REQUEST_ACTIONS)
export type BotTriggerRequestAction = z.infer<typeof BotTriggerRequestActionSchema>

const V26_BOT_WEBHOOK_PROVIDERS = [
  "telegram", "feishu", "lark", "slack", "wechat",
  "github", "linear", "sentry", "stripe", "vercel", "gitlab",
  "openai", "resend", "clerk", "polar", "cloudflare", "grafana", "datadog", "n8n", "generic",
] as const
const V26BotTriggerCategorySchema = z.enum(["webhook", "im"])
const V26BotWebhookProviderSchema = z.enum(V26_BOT_WEBHOOK_PROVIDERS)

const emailTriggerFields = {
  accountEmail: StrictEmailAddressSchema.optional(),
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).optional(),
  outboundPolicy: EmailOutboundPolicySchema.optional(),
  readScope: EmailReadScopeSchema.optional(),
}

const V26BotTriggerStoredCreateSpecSchema = z.strictObject({
  name: z.string().min(1),
  eventFilter: z.array(z.string()).nullable().optional(),
  payloadFilter: BotWebhookPayloadFilterSchema.nullable().optional(),
  coalesce: BotWebhookCoalesceSchema.nullable().optional(),
  instruction: z.string(),
  requireSecret: z.boolean().optional(),
  feishuRegion: BotImFeishuRegionSchema.optional(),
  feishuAppId: z.string().optional(),
  accessPolicy: BotImAccessPolicySchema.optional(),
  allowedSenders: z.array(z.string()).optional(),
  requireMentionInGroups: z.boolean().optional(),
})

const V26BotTriggerStoredUpdateSpecSchema = z.strictObject({
  name: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  eventFilter: z.array(z.string()).nullable().optional(),
  payloadFilter: BotWebhookPayloadFilterSchema.nullable().optional(),
  coalesce: BotWebhookCoalesceSchema.nullable().optional(),
  instruction: z.string().optional(),
  requireSecret: z.boolean().optional(),
  rotateCredentials: z.boolean().optional(),
  updateCredentials: z.boolean().optional(),
  feishuRegion: BotImFeishuRegionSchema.optional(),
  feishuAppId: z.string().optional(),
  accessPolicy: BotImAccessPolicySchema.optional(),
  allowedSenders: z.array(z.string()).optional(),
  requireMentionInGroups: z.boolean().optional(),
  regeneratePairingCode: z.boolean().optional(),
})

export const BotTriggerStoredCreateSpecSchema = V26BotTriggerStoredCreateSpecSchema.extend(emailTriggerFields)
export const BotTriggerStoredUpdateSpecSchema = V26BotTriggerStoredUpdateSpecSchema.extend(emailTriggerFields)

export const BotTriggerStoredAllowSenderSpecSchema = z.strictObject({
  senderId: z.string().min(1),
  senderLabel: z.string().nullable().optional(),
  chatLabel: z.string().nullable().optional(),
})

export const BotTriggerStoredSpecSchema = z.strictObject({
  action: BotTriggerRequestActionSchema,
  provider: BotWebhookProviderSchema,
  category: BotTriggerCategorySchema,
  transport: BotTriggerTransportSchema,
  targetTriggerId: z.string().min(1).nullable(),
  targetName: z.string().min(1),
  reason: z.string().min(1),
  create: BotTriggerStoredCreateSpecSchema.optional(),
  update: BotTriggerStoredUpdateSpecSchema.optional(),
  allowSender: BotTriggerStoredAllowSenderSpecSchema.optional(),
})
export type BotTriggerStoredSpec = z.infer<typeof BotTriggerStoredSpecSchema>

const V26BotTriggerStoredResultSchema = z.strictObject({
  triggerId: z.string().min(1),
  name: z.string().min(1),
  provider: V26BotWebhookProviderSchema,
  category: V26BotTriggerCategorySchema,
  transport: BotTriggerTransportSchema,
  connectionStatus: BotTriggerConnectionStatusSchema.optional(),
  deleted: z.boolean().optional(),
  added: z.boolean().optional(),
  senderId: z.string().optional(),
  botUsername: z.string().nullable().optional(),
})

export const BotTriggerStoredResultSchema = V26BotTriggerStoredResultSchema.extend({
  provider: BotWebhookProviderSchema,
  category: BotTriggerCategorySchema,
  accountEmail: StrictEmailAddressSchema.nullable().optional(),
  machineName: z.string().nullable().optional(),
  outboundPolicy: EmailOutboundPolicySchema.nullable().optional(),
})
export type BotTriggerStoredResult = z.infer<typeof BotTriggerStoredResultSchema>

export const V26BotTriggerRequestPayloadSchema = z.strictObject({
  requestId: z.string().min(1),
  status: OwnerApprovalStatusSchema,
  requesterId: z.string().min(1),
  ownerUserId: z.string().min(1),
  createdAt: z.string().min(1),
  resolvedAt: z.string().nullable(),
  action: BotTriggerRequestActionSchema,
  provider: V26BotWebhookProviderSchema,
  category: V26BotTriggerCategorySchema,
  transport: BotTriggerTransportSchema,
  targetTriggerId: z.string().min(1).nullable(),
  targetName: z.string().min(1),
  reason: z.string().min(1),
  create: V26BotTriggerStoredCreateSpecSchema.optional(),
  update: V26BotTriggerStoredUpdateSpecSchema.optional(),
  allowSender: BotTriggerStoredAllowSenderSpecSchema.optional(),
  result: V26BotTriggerStoredResultSchema.nullable().optional(),
})
export type V26BotTriggerRequestPayload = z.infer<typeof V26BotTriggerRequestPayloadSchema>

export const BotTriggerRequestPayloadSchema = V26BotTriggerRequestPayloadSchema.extend({
  provider: BotWebhookProviderSchema,
  category: BotTriggerCategorySchema,
  create: BotTriggerStoredCreateSpecSchema.optional(),
  update: BotTriggerStoredUpdateSpecSchema.optional(),
  result: BotTriggerStoredResultSchema.nullable().optional(),
})
export type BotTriggerRequestPayload = z.infer<typeof BotTriggerRequestPayloadSchema>

export const BotTriggerRequestEmbedSchema = z.strictObject({
  kind: z.literal("bot_trigger_request"),
  payload: BotTriggerRequestPayloadSchema,
})
export type BotTriggerRequestEmbed = z.infer<typeof BotTriggerRequestEmbedSchema>

export function extractBotTriggerRequestEmbed(
  embeds: readonly unknown[] | undefined,
): BotTriggerRequestPayload | null {
  for (const item of embeds ?? []) {
    if (item && typeof item === "object" && (item as { kind?: unknown }).kind === "bot_trigger_request") {
      const parsed = BotTriggerRequestEmbedSchema.safeParse(item)
      if (parsed.success) return parsed.data.payload
    }
  }
  return null
}
