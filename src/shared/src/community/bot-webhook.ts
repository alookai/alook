import { z } from "zod"
import { OwnerAuthEnvelopeSchema } from "../contracts/owner-auth-envelope"
import {
  BOT_TRIGGER_CATEGORIES,
  BOT_TRIGGER_TRANSPORTS,
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_PROVIDERS,
  type BotTriggerCategory,
  type BotTriggerTransport,
  type BotWebhookProtocol,
  type BotWebhookProvider,
  type BotWebhookProviderMeta,
  type BotWebhookSecretMode,
} from "./bot-webhook-meta"
export {
  BOT_TRIGGER_CATEGORIES,
  BOT_TRIGGER_TRANSPORTS,
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_PROVIDERS,
  type BotTriggerCategory,
  type BotTriggerTransport,
  type BotWebhookProtocol,
  type BotWebhookProvider,
  type BotWebhookProviderMeta,
  type BotWebhookSecretMode,
}
import {
  BOT_WEBHOOK_EVENT_NAME_MAX_LENGTH,
  BOT_WEBHOOK_MAX_EVENT_FILTERS,
  BotWebhookEventFilterSchema,
  matchesWebhookEventFilter,
} from "./bot-webhook-event-filter"
import {
  BotWebhookCoalesceSchema,
  BotWebhookPayloadFilterSchema,
} from "./bot-webhook-payload-filter"
import { BOT_WEBHOOK_INSTRUCTION_MAX_LENGTH } from "./bot-webhook-formatters"
export * from "./bot-webhook-formatters"
import {
  BOT_IM_ACCESS_POLICIES,
  BOT_IM_DAEMON_STATUSES,
  BOT_IM_MAX_ALLOWED_SENDERS,
  BOT_IM_PROVIDERS,
  BOT_IM_QR_STATUSES,
  BOT_IM_SENDER_ID_MAX_LENGTH,
  BotImAccessPolicySchema,
  BotImDaemonStatusSchema,
  BotImProviderSchema,
  BotImQrStatusSchema,
  type BotImAccessPolicy,
  type BotImDaemonStatus,
  type BotImProvider,
  type BotImQrStatus,
} from "../contracts/im-contract"
import {
  EMAIL_FOLDER_MAX_LENGTH,
  EmailOutboundPolicySchema,
  EmailReadScopeSchema,
  SafeEmailHeaderStringSchema,
  StrictEmailAddressSchema,
} from "../contracts/email-send-approval-embed"
import {
  EMAIL_REPLY_REF_PREFIX,
  EmailAuthTypeSchema,
  EmailReplyModeSchema,
  parseEmailReplyRefPlatform,
  type BotEmailProvider,
} from "../contracts/email-trigger-contract"

export const BotTriggerCategorySchema = z.enum(BOT_TRIGGER_CATEGORIES)

export const BotTriggerTransportSchema = z.enum(BOT_TRIGGER_TRANSPORTS)

export const BOT_TRIGGER_CONNECTION_STATUSES = [
  "connected",
  "setup_required",
  "pairing_required",
  "scan_required",
  "session_expired",
  "machine_offline",
  "paused",
  "error",
] as const
export const BotTriggerConnectionStatusSchema = z.enum(BOT_TRIGGER_CONNECTION_STATUSES)
export type BotTriggerConnectionStatus = z.infer<typeof BotTriggerConnectionStatusSchema>

export const BOT_IM_FEISHU_REGIONS = ["cn", "global"] as const
export const BotImFeishuRegionSchema = z.enum(BOT_IM_FEISHU_REGIONS)
export type BotImFeishuRegion = z.infer<typeof BotImFeishuRegionSchema>

export const BOT_IM_REPLY_REF_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const BOT_IM_PAIRING_CODE_TTL_MS = 10 * 60 * 1000

export const BOT_WEBHOOK_DELIVERY_STATUSES = [
  "pending",
  "dispatched",
  "blocked",
  "ignored",
  "failed",
] as const

export const BOT_WEBHOOK_DELIVERY_DIRECTIONS = ["inbound", "outbound"] as const
export const BotWebhookDeliveryDirectionSchema = z.enum(BOT_WEBHOOK_DELIVERY_DIRECTIONS)
export type BotWebhookDeliveryDirection = z.infer<typeof BotWebhookDeliveryDirectionSchema>

export const BOT_WEBHOOK_NAME_MAX_LENGTH = 80
export const BOT_WEBHOOK_SECRET_MIN_LENGTH = 8
export const BOT_WEBHOOK_SECRET_MAX_LENGTH = 256
export const BOT_WEBHOOK_MAX_PER_BOT = 20
export { BOT_WEBHOOK_MAX_EVENT_FILTERS, BOT_WEBHOOK_EVENT_NAME_MAX_LENGTH }
export const BOT_WEBHOOK_MAX_BODY_BYTES = 262_144
export const BOT_WEBHOOK_DELIVERY_RETENTION = 50
export const BOT_WEBHOOK_DELIVERY_LIST_DEFAULT = 20

export const BotWebhookProviderSchema = z.enum(BOT_WEBHOOK_PROVIDERS)

export const BotWebhookDeliveryStatusSchema = z.enum(BOT_WEBHOOK_DELIVERY_STATUSES)
export type BotWebhookDeliveryStatus = z.infer<typeof BotWebhookDeliveryStatusSchema>

export { BotWebhookEventFilterSchema, matchesWebhookEventFilter }

const SigningSecretInputSchema = z
  .string()
  .trim()
  .min(
    BOT_WEBHOOK_SECRET_MIN_LENGTH,
    `Security key must be at least ${BOT_WEBHOOK_SECRET_MIN_LENGTH} characters`,
  )
  .max(
    BOT_WEBHOOK_SECRET_MAX_LENGTH,
    `Security key must be at most ${BOT_WEBHOOK_SECRET_MAX_LENGTH} characters`,
  )

const ImAllowedSenderSchema = z
  .string()
  .trim()
  .min(1)
  .max(BOT_IM_SENDER_ID_MAX_LENGTH)

export const BotImAllowedSendersSchema = z
  .array(ImAllowedSenderSchema)
  .max(BOT_IM_MAX_ALLOWED_SENDERS)
  .transform((items) => [...new Set(items)])

export const BotImConfigSchema = z.object({
  region: BotImFeishuRegionSchema.optional(),
  botUsername: z.string().max(128).nullable().optional(),
  botAccountLabel: z.string().max(128).nullable().optional(),
  feishuAppId: z.string().max(128).nullable().optional(),
  feishuVerifiedAtMs: z.number().int().nonnegative().nullable().optional(),
  slackVerifiedAtMs: z.number().int().nonnegative().nullable().optional(),
  accessPolicy: BotImAccessPolicySchema.default("allowlist"),
  allowedSenders: z.array(z.string().max(BOT_IM_SENDER_ID_MAX_LENGTH)).max(BOT_IM_MAX_ALLOWED_SENDERS).default([]),
  requireMentionInGroups: z.boolean().default(true),
  pairingCode: z.string().regex(/^\d{6}$/).nullable().optional(),
  pairingExpiresAtMs: z.number().int().nonnegative().nullable().optional(),
  daemonStatus: BotImDaemonStatusSchema.nullable().optional(),
  daemonLastError: z.string().max(512).nullable().optional(),
  daemonUpdatedAtMs: z.number().int().nonnegative().nullable().optional(),
  accountEmail: StrictEmailAddressSchema.nullable().optional(),
  authType: EmailAuthTypeSchema.nullable().optional(),
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).nullable().optional(),
  outboundPolicy: EmailOutboundPolicySchema.nullable().optional(),
  replyMode: EmailReplyModeSchema.nullable().optional(),
  readScope: EmailReadScopeSchema.nullable().optional(),
})
export type BotImConfig = z.infer<typeof BotImConfigSchema>

export const DEFAULT_BOT_IM_CONFIG: BotImConfig = {
  accessPolicy: "allowlist",
  allowedSenders: [],
  requireMentionInGroups: true,
}

export function defaultBotImAccessPolicy(provider: BotWebhookProvider): BotImAccessPolicy {
  return provider === "wechat" ? "anyone" : "allowlist"
}

export function parseBotImConfig(raw: string | null | undefined): BotImConfig {
  if (!raw) return { ...DEFAULT_BOT_IM_CONFIG, allowedSenders: [] }
  try {
    const parsed = BotImConfigSchema.safeParse(JSON.parse(raw))
    if (parsed.success) return parsed.data
  } catch {
    // Fall back to safe defaults on malformed JSON.
  }
  return { ...DEFAULT_BOT_IM_CONFIG, allowedSenders: [] }
}

export function getProviderCategory(provider: BotWebhookProvider): BotTriggerCategory {
  return BOT_WEBHOOK_PROVIDER_META[provider].category
}

export function getProviderTransport(provider: BotWebhookProvider): BotTriggerTransport {
  return BOT_WEBHOOK_PROVIDER_META[provider].transport
}

export function isFeishuFamilyProvider(provider: string): provider is "feishu" | "lark" {
  return provider === "feishu" || provider === "lark"
}

export function resolveFeishuRegion(
  provider: string,
  configRegion?: BotImFeishuRegion | null,
): BotImFeishuRegion {
  if (provider === "lark") return "global"
  return configRegion ?? "cn"
}

export function computeBotTriggerConnectionStatus(input: {
  provider: BotWebhookProvider
  category: BotTriggerCategory
  transport: BotTriggerTransport
  enabled: boolean
  hasSigningSecret: boolean
  hasOutboundCredentials: boolean
  config: BotImConfig
  machineOnline?: boolean | null
}): BotTriggerConnectionStatus {
  if (!input.enabled) return "paused"

  if (input.transport === "daemon_poll") {
    if (input.machineOnline === false) return "machine_offline"
    const daemonStatus = input.config.daemonStatus
    if (daemonStatus === "connected") return "connected"
    if (daemonStatus === "session_expired") return "session_expired"
    if (daemonStatus === "error") return "error"
    return input.category === "email" ? "setup_required" : "scan_required"
  }

  if (input.category === "im") {
    const needsPairing =
      input.config.accessPolicy === "allowlist" && input.config.allowedSenders.length === 0
    if (input.provider === "telegram") {
      if (!input.hasOutboundCredentials || !input.hasSigningSecret) return "setup_required"
      return needsPairing ? "pairing_required" : "connected"
    }
    if (isFeishuFamilyProvider(input.provider)) {
      if (!input.hasOutboundCredentials || !input.config.feishuAppId) return "setup_required"
      if (!input.config.feishuVerifiedAtMs) return "setup_required"
      return needsPairing ? "pairing_required" : "connected"
    }
    if (input.provider === "slack") {
      if (!input.hasSigningSecret || !input.hasOutboundCredentials) return "setup_required"
      return needsPairing ? "pairing_required" : "connected"
    }
  }

  const meta = BOT_WEBHOOK_PROVIDER_META[input.provider]
  if (meta.secretMode === "external" && !input.hasSigningSecret) return "setup_required"
  return "connected"
}

export const BotWebhookLastDeliverySchema = z.strictObject({
  id: z.string().min(1),
  direction: BotWebhookDeliveryDirectionSchema.optional(),
  senderId: z.string().nullable().optional(),
  senderLabel: z.string().nullable().optional(),
  chatLabel: z.string().nullable().optional(),
  status: BotWebhookDeliveryStatusSchema,
  eventType: z.string().min(1),
  summary: z.string(),
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
})
export type BotWebhookLastDelivery = z.infer<typeof BotWebhookLastDeliverySchema>

export const BotWebhookDeliverySchema = z.strictObject({
  id: z.string().min(1),
  webhookId: z.string().min(1),
  direction: BotWebhookDeliveryDirectionSchema,
  senderId: z.string().nullable(),
  senderLabel: z.string().nullable(),
  chatLabel: z.string().nullable(),
  eventType: z.string().min(1),
  summary: z.string(),
  status: BotWebhookDeliveryStatusSchema,
  lastError: z.string().nullable(),
  externalDeliveryId: z.string().nullable(),
  createdAt: z.iso.datetime(),
  dispatchedAt: z.iso.datetime().nullable(),
})
export type BotWebhookDelivery = z.infer<typeof BotWebhookDeliverySchema>

export const BotWebhookSummarySchema = z.strictObject({
  id: z.string().min(1),
  botId: z.string().min(1),
  name: z.string().min(1),
  provider: BotWebhookProviderSchema,
  category: BotTriggerCategorySchema,
  transport: BotTriggerTransportSchema,
  connectionStatus: BotTriggerConnectionStatusSchema,
  hasSigningSecret: z.boolean(),
  hasOutboundCredentials: z.boolean(),
  accessPolicy: BotImAccessPolicySchema,
  allowedSenders: z.array(z.string()),
  requireMentionInGroups: z.boolean(),
  pairingCode: z.string().nullable(),
  pairingExpiresAt: z.iso.datetime().nullable(),
  botUsername: z.string().nullable(),
  botAccountLabel: z.string().nullable(),
  region: BotImFeishuRegionSchema.nullable(),
  feishuAppId: z.string().nullable(),
  machineName: z.string().nullable(),
  machineOnline: z.boolean().nullable(),
  daemonLastError: z.string().nullable(),
  accountEmail: StrictEmailAddressSchema.nullable().optional(),
  authType: EmailAuthTypeSchema.nullable().optional(),
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).nullable().optional(),
  outboundPolicy: EmailOutboundPolicySchema.nullable().optional(),
  replyMode: EmailReplyModeSchema.nullable().optional(),
  readScope: EmailReadScopeSchema.nullable().optional(),
  eventFilter: z.array(z.string()).nullable(),
  payloadFilter: BotWebhookPayloadFilterSchema.nullable().default(null),
  coalesce: BotWebhookCoalesceSchema.nullable().default(null),
  instruction: z.string(),
  enabled: z.boolean(),
  lastTriggeredAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  lastDelivery: BotWebhookLastDeliverySchema.nullable(),
})
export type BotWebhookSummary = z.infer<typeof BotWebhookSummarySchema>

const ImSecretFieldSchema = z.string().trim().min(1).max(512)
const EMAIL_TRIGGER_OPTIONAL_FIELDS = {
  accountEmail: StrictEmailAddressSchema.optional(),
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).optional(),
  outboundPolicy: EmailOutboundPolicySchema.optional(),
  replyMode: EmailReplyModeSchema.optional(),
  readScope: EmailReadScopeSchema.optional(),
}

const BOT_WEBHOOK_SHARED_OPTIONAL_FIELDS = {
  eventFilter: BotWebhookEventFilterSchema.nullable().optional(),
  payloadFilter: BotWebhookPayloadFilterSchema.nullable().optional(),
  coalesce: BotWebhookCoalesceSchema.nullable().optional(),
  requireSecret: z.boolean().optional(),
  signingSecret: SigningSecretInputSchema.optional(),
  botToken: ImSecretFieldSchema.optional(),
  feishuRegion: BotImFeishuRegionSchema.optional(),
  feishuAppId: z.string().trim().min(1).max(128).optional(),
  feishuAppSecret: ImSecretFieldSchema.optional(),
  feishuVerificationToken: z.string().trim().max(256).optional(),
  feishuEncryptKey: z.string().trim().max(256).optional(),
  accessPolicy: BotImAccessPolicySchema.optional(),
  allowedSenders: BotImAllowedSendersSchema.optional(),
  requireMentionInGroups: z.boolean().optional(),
  ...EMAIL_TRIGGER_OPTIONAL_FIELDS,
}

export const BotWebhookCreateSchema = z.strictObject({
  name: z.string().trim().min(1, "Name is required").max(BOT_WEBHOOK_NAME_MAX_LENGTH),
  provider: BotWebhookProviderSchema,
  instruction: z.string().trim().max(BOT_WEBHOOK_INSTRUCTION_MAX_LENGTH).optional().default(""),
  ...BOT_WEBHOOK_SHARED_OPTIONAL_FIELDS,
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
})
export type BotWebhookCreateInput = z.infer<typeof BotWebhookCreateSchema>

export const BotWebhookUpdateSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(BOT_WEBHOOK_NAME_MAX_LENGTH).optional(),
    enabled: z.boolean().optional(),
    instruction: z.string().trim().max(BOT_WEBHOOK_INSTRUCTION_MAX_LENGTH).optional(),
    rotateCredentials: z.boolean().optional(),
    regeneratePairingCode: z.boolean().optional(),
    ...BOT_WEBHOOK_SHARED_OPTIONAL_FIELDS,
    ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  })
  .refine(
    (v) =>
      Object.entries(v).some(([k, val]) =>
        k === "ownerAuth"
          ? false
          : k === "rotateCredentials" || k === "regeneratePairingCode"
            ? val === true
            : val !== undefined,
      ),
    { error: "At least one field must be provided" },
  )
export type BotWebhookUpdateInput = z.infer<typeof BotWebhookUpdateSchema>

export const BotWebhookCreateResponseSchema = z.strictObject({
  webhook: BotWebhookSummarySchema,
  webhookUrl: z.url().optional(),
  signingSecret: z.string().nullable(),
})
export type BotWebhookCreateResponse = z.infer<typeof BotWebhookCreateResponseSchema>

export const BotWebhookUpdateResponseSchema = z.strictObject({
  webhook: BotWebhookSummarySchema,
  webhookUrl: z.url().optional(),
  signingSecret: z.string().nullable().optional(),
})
export type BotWebhookUpdateResponse = z.infer<typeof BotWebhookUpdateResponseSchema>

export const BotWebhookListResponseSchema = z.strictObject({
  webhooks: z.array(BotWebhookSummarySchema),
  gmailOAuthEnabled: z.boolean().optional(),
})

export const BotWebhookDeliveriesResponseSchema = z.strictObject({
  deliveries: z.array(BotWebhookDeliverySchema),
})

export const BotWebhookTestResponseSchema = z.strictObject({
  delivery: BotWebhookDeliverySchema,
})
export type BotWebhookTestResponse = z.infer<typeof BotWebhookTestResponseSchema>

export const BotImAllowSenderRequestSchema = z.strictObject({
  senderId: ImAllowedSenderSchema,
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
})

export const BotImAllowSenderResponseSchema = z.strictObject({
  webhook: BotWebhookSummarySchema,
  added: z.boolean(),
})
export type BotImAllowSenderResponse = z.infer<typeof BotImAllowSenderResponseSchema>

export const BotImQrStartResponseSchema = z.strictObject({
  sessionId: z.string().min(1),
  qrUrl: z.string().min(1),
  expiresAt: z.iso.datetime(),
  status: BotImQrStatusSchema,
})
export type BotImQrStartResponse = z.infer<typeof BotImQrStartResponseSchema>

export const BotImQrStatusResponseSchema = z.strictObject({
  triggerId: z.string().min(1),
  connectionStatus: BotTriggerConnectionStatusSchema,
  qrStatus: BotImQrStatusSchema,
  sessionId: z.string().nullable(),
  qrUrl: z.string().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  botAccountLabel: z.string().nullable(),
  error: z.string().nullable(),
})
export type BotImQrStatusResponse = z.infer<typeof BotImQrStatusResponseSchema>

export type BotExternalReplyPlatform = BotImProvider | BotEmailProvider

export const IM_REPLY_REF_PREFIX: Record<BotExternalReplyPlatform, string> = {
  telegram: "ext_tg_",
  feishu: "ext_fs_",
  lark: "ext_lk_",
  slack: "ext_sl_",
  wechat: "ext_wx_",
  ...EMAIL_REPLY_REF_PREFIX,
}

export function parseImReplyRefPlatform(ref: string): BotExternalReplyPlatform | null {
  const emailPlatform = parseEmailReplyRefPlatform(ref)
  if (emailPlatform) return emailPlatform
  const trimmed = ref.trim()
  for (const provider of BOT_IM_PROVIDERS) {
    if (trimmed.startsWith(IM_REPLY_REF_PREFIX[provider])) return provider
  }
  return null
}

export {
  BOT_IM_ACCESS_POLICIES,
  BOT_IM_DAEMON_STATUSES,
  BOT_IM_MAX_ALLOWED_SENDERS,
  BOT_IM_PROVIDERS,
  BOT_IM_QR_STATUSES,
  BOT_IM_SENDER_ID_MAX_LENGTH,
  BotImAccessPolicySchema,
  BotImDaemonStatusSchema,
  BotImProviderSchema,
  BotImQrStatusSchema,
  type BotImAccessPolicy,
  type BotImDaemonStatus,
  type BotImProvider,
  type BotImQrStatus,
}
