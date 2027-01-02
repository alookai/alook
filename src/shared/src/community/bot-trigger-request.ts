import { z } from "zod"
import { OwnerAuthEnvelopeSchema } from "../contracts/owner-auth-envelope"
import {
  EMAIL_FOLDER_MAX_LENGTH,
  EmailOutboundPolicySchema,
  EmailReadScopeSchema,
  SafeEmailHeaderStringSchema,
  StrictEmailAddressSchema,
} from "../contracts/email-send-approval-embed"
import {
  BOT_IM_ACCESS_POLICIES,
  BOT_IM_MAX_ALLOWED_SENDERS,
  BOT_IM_SENDER_ID_MAX_LENGTH,
  BotImAccessPolicySchema,
} from "../contracts/im-contract"
import {
  BotWebhookCoalesceSchema,
  BotWebhookPayloadFilterSchema,
} from "./bot-webhook-payload-filter"
import {
  BOT_WEBHOOK_INSTRUCTION_MAX_LENGTH,
  BOT_WEBHOOK_NAME_MAX_LENGTH,
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_PROVIDERS,
  isFeishuFamilyProvider,
  BOT_WEBHOOK_SECRET_MAX_LENGTH,
  BOT_WEBHOOK_SECRET_MIN_LENGTH,
  BotImFeishuRegionSchema,
  BotWebhookEventFilterSchema,
  BotWebhookProviderSchema,
  type BotTriggerCategory,
  type BotWebhookProvider,
} from "./bot-webhook"
import {
  BOT_TRIGGER_REQUEST_ACTIONS,
  BotTriggerRequestActionSchema,
  BotTriggerRequestEmbedSchema,
  BotTriggerRequestPayloadSchema,
  BotTriggerStoredAllowSenderSpecSchema,
  BotTriggerStoredCreateSpecSchema,
  BotTriggerStoredResultSchema,
  BotTriggerStoredSpecSchema,
  BotTriggerStoredUpdateSpecSchema,
  V26BotTriggerRequestPayloadSchema,
  extractBotTriggerRequestEmbed,
  type BotTriggerRequestAction,
  type BotTriggerRequestEmbed,
  type BotTriggerRequestPayload,
  type BotTriggerStoredResult,
  type BotTriggerStoredSpec,
  type V26BotTriggerRequestPayload,
} from "./bot-trigger-request-embed"
export {
  BOT_TRIGGER_REQUEST_ACTIONS,
  BotTriggerRequestActionSchema,
  BotTriggerRequestEmbedSchema,
  BotTriggerRequestPayloadSchema,
  BotTriggerStoredAllowSenderSpecSchema,
  BotTriggerStoredCreateSpecSchema,
  BotTriggerStoredResultSchema,
  BotTriggerStoredSpecSchema,
  BotTriggerStoredUpdateSpecSchema,
  V26BotTriggerRequestPayloadSchema,
  extractBotTriggerRequestEmbed,
  type BotTriggerRequestAction,
  type BotTriggerRequestEmbed,
  type BotTriggerRequestPayload,
  type BotTriggerStoredResult,
  type BotTriggerStoredSpec,
  type V26BotTriggerRequestPayload,
}
import { OwnerApprovalRequestError } from "./owner-approval"

export const BOT_TRIGGER_REQUEST_BODY_MAX_BYTES = 32 * 1024
export const BOT_TRIGGER_REQUEST_REASON_MAX = 500

export const BOT_TRIGGER_FORBIDDEN_BOT_SECRET_FIELDS = [
  "signingSecret",
  "botToken",
  "feishuAppSecret",
  "feishuVerificationToken",
  "feishuEncryptKey",
  "appPassword",
] as const

export function findForbiddenBotSecretField(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  for (const key of BOT_TRIGGER_FORBIDDEN_BOT_SECRET_FIELDS) {
    if (key in record && record[key] !== undefined) return key
  }
  return null
}

const ReasonSchema = z
  .string()
  .trim()
  .min(1, "Reason is required")
  .max(BOT_TRIGGER_REQUEST_REASON_MAX)

const TargetTriggerIdSchema = z.string().trim().min(1, "Trigger id is required").max(128)

const AllowedSenderSchema = z
  .string()
  .trim()
  .min(1, "Sender ID cannot be empty")
  .max(BOT_IM_SENDER_ID_MAX_LENGTH)

const AllowedSendersSchema = z
  .array(AllowedSenderSchema)
  .max(BOT_IM_MAX_ALLOWED_SENDERS)
  .transform((items) => [...new Set(items)])

const OwnerSecretFieldSchema = z.string().trim().min(1).max(512)
const OwnerSigningSecretSchema = z
  .string()
  .trim()
  .min(BOT_WEBHOOK_SECRET_MIN_LENGTH, `Signing secret must be at least ${BOT_WEBHOOK_SECRET_MIN_LENGTH} characters`)
  .max(BOT_WEBHOOK_SECRET_MAX_LENGTH)

export const BotTriggerCreateFieldsSchema = z.strictObject({
  provider: BotWebhookProviderSchema,
  name: z.string().trim().min(1, "Name is required").max(BOT_WEBHOOK_NAME_MAX_LENGTH),
  eventFilter: BotWebhookEventFilterSchema.nullable().optional(),
  payloadFilter: BotWebhookPayloadFilterSchema.nullable().optional(),
  coalesce: BotWebhookCoalesceSchema.nullable().optional(),
  instruction: z.string().trim().max(BOT_WEBHOOK_INSTRUCTION_MAX_LENGTH).optional().default(""),
  requireSecret: z.boolean().optional(),
  feishuRegion: BotImFeishuRegionSchema.optional(),
  feishuAppId: z.string().trim().min(1).max(128).optional(),
  accessPolicy: BotImAccessPolicySchema.optional(),
  allowedSenders: AllowedSendersSchema.optional(),
  requireMentionInGroups: z.boolean().optional(),
  accountEmail: StrictEmailAddressSchema.optional(),
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).optional(),
  outboundPolicy: EmailOutboundPolicySchema.optional(),
  readScope: EmailReadScopeSchema.optional(),
})

export const BotTriggerUpdateFieldsSchema = z.strictObject({
  name: z.string().trim().min(1).max(BOT_WEBHOOK_NAME_MAX_LENGTH).optional(),
  enabled: z.boolean().optional(),
  eventFilter: BotWebhookEventFilterSchema.nullable().optional(),
  payloadFilter: BotWebhookPayloadFilterSchema.nullable().optional(),
  coalesce: BotWebhookCoalesceSchema.nullable().optional(),
  instruction: z.string().trim().max(BOT_WEBHOOK_INSTRUCTION_MAX_LENGTH).optional(),
  requireSecret: z.boolean().optional(),
  rotateCredentials: z.boolean().optional(),
  updateCredentials: z.boolean().optional(),
  feishuRegion: BotImFeishuRegionSchema.optional(),
  feishuAppId: z.string().trim().min(1).max(128).optional(),
  accessPolicy: BotImAccessPolicySchema.optional(),
  allowedSenders: AllowedSendersSchema.optional(),
  requireMentionInGroups: z.boolean().optional(),
  regeneratePairingCode: z.boolean().optional(),
  accountEmail: StrictEmailAddressSchema.optional(),
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).optional(),
  outboundPolicy: EmailOutboundPolicySchema.optional(),
  readScope: EmailReadScopeSchema.optional(),
})

export function hasAnyTriggerUpdateField(
  v: Partial<z.infer<typeof BotTriggerUpdateFieldsSchema>>,
  options?: { includeUpdateCredentials?: boolean },
): boolean {
  const includeUpdateCredentials = options?.includeUpdateCredentials ?? true
  return (
    v.name !== undefined ||
    v.enabled !== undefined ||
    v.eventFilter !== undefined ||
    v.payloadFilter !== undefined ||
    v.coalesce !== undefined ||
    v.instruction !== undefined ||
    v.requireSecret !== undefined ||
    v.rotateCredentials === true ||
    (includeUpdateCredentials && v.updateCredentials === true) ||
    v.feishuRegion !== undefined ||
    v.feishuAppId !== undefined ||
    v.accessPolicy !== undefined ||
    v.allowedSenders !== undefined ||
    v.requireMentionInGroups !== undefined ||
    v.regeneratePairingCode === true ||
    v.accountEmail !== undefined ||
    v.folderOrLabel !== undefined ||
    v.outboundPolicy !== undefined ||
    v.readScope !== undefined
  )
}

export const BotTriggerCreateProposalSchema = BotTriggerCreateFieldsSchema.extend({
  action: z.literal("create"),
  reason: ReasonSchema,
})

export const BotTriggerUpdateProposalSchema = BotTriggerUpdateFieldsSchema.extend({
  action: z.literal("update"),
  targetTriggerId: TargetTriggerIdSchema,
  reason: ReasonSchema,
}).refine(hasAnyTriggerUpdateField, { error: "At least one update field must be provided" })

export const BotTriggerDeleteProposalSchema = z.strictObject({
  action: z.literal("delete"),
  targetTriggerId: TargetTriggerIdSchema,
  reason: ReasonSchema,
})

export const BotTriggerAllowSenderProposalSchema = z.strictObject({
  action: z.literal("allow_sender"),
  targetTriggerId: TargetTriggerIdSchema,
  senderId: AllowedSenderSchema,
  reason: ReasonSchema,
})

export const BotTriggerRequestProposalSchema = z.discriminatedUnion("action", [
  BotTriggerCreateProposalSchema,
  BotTriggerUpdateProposalSchema,
  BotTriggerDeleteProposalSchema,
  BotTriggerAllowSenderProposalSchema,
])
export type BotTriggerRequestProposal = z.infer<typeof BotTriggerRequestProposalSchema>

const RequestIdField = { requestId: z.string().trim().min(1).max(128) }

export const BotTriggerRequestSubmitSchema = z.discriminatedUnion("action", [
  BotTriggerCreateProposalSchema.extend(RequestIdField),
  BotTriggerUpdateProposalSchema.extend(RequestIdField),
  BotTriggerDeleteProposalSchema.extend(RequestIdField),
  BotTriggerAllowSenderProposalSchema.extend(RequestIdField),
])
export type BotTriggerRequestSubmit = z.infer<typeof BotTriggerRequestSubmitSchema>

export const BotTriggerDecisionSchema = z.strictObject({
  decision: z.enum(["approve", "decline"]),
  signingSecret: OwnerSigningSecretSchema.optional(),
  botToken: OwnerSecretFieldSchema.optional(),
  feishuAppId: z.string().trim().min(1).max(128).optional(),
  feishuAppSecret: OwnerSecretFieldSchema.optional(),
  feishuVerificationToken: z.string().trim().max(256).optional(),
  feishuEncryptKey: z.string().trim().max(256).optional(),
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
})
export type BotTriggerDecisionInput = z.infer<typeof BotTriggerDecisionSchema>

export class BotTriggerRequestError extends OwnerApprovalRequestError {}

export interface BotTriggerProviderCatalogEntry {
  id: BotWebhookProvider
  label: string
  category: BotTriggerCategory
  transport: "cloud_webhook" | "daemon_poll"
  supportsGroups: boolean
  shortDescription: string
  secretMode: "generated" | "external" | "optional" | "none"
  botCreateFields: readonly string[]
  ownerApprovalSecretFields: readonly string[]
  setupSteps: readonly string[]
}

function ownerApprovalSecretFieldsFor(provider: BotWebhookProvider): readonly string[] {
  const meta = BOT_WEBHOOK_PROVIDER_META[provider]
  if (provider === "telegram") return ["botToken (required on DM approval card)"]
  if (isFeishuFamilyProvider(provider)) {
    return [
      "feishuAppId (required on DM approval card if omitted by bot)",
      "feishuAppSecret (required on DM approval card)",
      "feishuVerificationToken (optional)",
      "feishuEncryptKey (optional)",
    ]
  }
  if (provider === "slack") {
    return [
      "signingSecret (required on DM approval card)",
      "botToken (xoxb-... required on DM approval card)",
    ]
  }
  if (provider === "wechat") return ["QR scan on DM approval card after approval"]
  if (meta.category === "email") {
    return ["Gmail address & 16-letter App Password (entered by owner directly on the DM approval card; connects via owner's online computer)"]
  }
  if (meta.secretMode === "external") return ["signingSecret (entered by owner on DM approval card or after approval)"]
  if (meta.secretMode === "optional") return ["signingSecret (optional; auto-generated when requireSecret=true)"]
  return []
}

function botCreateFieldsFor(provider: BotWebhookProvider): readonly string[] {
  const meta = BOT_WEBHOOK_PROVIDER_META[provider]
  const common = ["provider", "name", "reason", "instruction?"]
  if (meta.category === "email") {
    return [
      ...common,
      "accountEmail?",
      "folderOrLabel?",
      "outboundPolicy? (approval_required|auto_send)",
      "readScope? (allowed_senders|folder)",
      "allowedSenders?",
    ]
  }
  if (meta.category === "im") {
    const imFields = [
      ...common,
      `accessPolicy? (${BOT_IM_ACCESS_POLICIES.join("|")})`,
      "allowedSenders?",
      ...(meta.supportsGroups ? ["requireMentionInGroups?"] : []),
    ]
    if (provider === "feishu") return [...imFields, "feishuRegion? (cn|global)", "feishuAppId?"]
    if (provider === "lark") return [...imFields, "feishuAppId?"]
    return imFields
  }
  return [
    ...common,
    "eventFilter?",
    "payloadFilter?",
    "coalesce?",
    ...(meta.secretMode === "optional" ? ["requireSecret?"] : []),
  ]
}

export function getBotTriggerProviderCatalog(provider?: string): BotTriggerProviderCatalogEntry[] {
  const ids = provider
    ? BOT_WEBHOOK_PROVIDERS.filter((id) => id === provider)
    : [...BOT_WEBHOOK_PROVIDERS]
  return ids.map((id) => {
    const meta = BOT_WEBHOOK_PROVIDER_META[id]
    return {
      id: meta.id,
      label: meta.label,
      category: meta.category,
      transport: meta.transport,
      supportsGroups: meta.supportsGroups,
      shortDescription: meta.shortDescription,
      secretMode: meta.secretMode,
      botCreateFields: botCreateFieldsFor(id),
      ownerApprovalSecretFields: ownerApprovalSecretFieldsFor(id),
      setupSteps: meta.setupSteps,
    }
  })
}
