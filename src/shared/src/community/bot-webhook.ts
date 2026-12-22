import { z } from "zod"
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
  EMAIL_REPLY_REF_PREFIX,
  EmailOutboundPolicySchema,
  EmailReadScopeSchema,
  SafeEmailHeaderStringSchema,
  StrictEmailAddressSchema,
  parseEmailReplyRefPlatform,
  type BotEmailProvider,
} from "../contracts/email-trigger-contract"

export const BOT_TRIGGER_CATEGORIES = ["webhook", "im", "email"] as const
export const BotTriggerCategorySchema = z.enum(BOT_TRIGGER_CATEGORIES)
export type BotTriggerCategory = z.infer<typeof BotTriggerCategorySchema>

export const BOT_TRIGGER_TRANSPORTS = ["cloud_webhook", "daemon_poll"] as const
export const BotTriggerTransportSchema = z.enum(BOT_TRIGGER_TRANSPORTS)
export type BotTriggerTransport = z.infer<typeof BotTriggerTransportSchema>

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

export const BOT_WEBHOOK_PROVIDERS = [
  "telegram",
  "feishu",
  "lark",
  "slack",
  "wechat",
  "gmail",
  "github",
  "linear",
  "sentry",
  "stripe",
  "vercel",
  "gitlab",
  "openai",
  "resend",
  "clerk",
  "polar",
  "cloudflare",
  "grafana",
  "datadog",
  "n8n",
  "generic",
] as const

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
export type BotWebhookProvider = z.infer<typeof BotWebhookProviderSchema>

export type BotWebhookProtocol =
  | "telegram"
  | "feishu"
  | "slack"
  | "wechat"
  | "gmail"
  | "github"
  | "linear"
  | "sentry"
  | "stripe"
  | "vercel"
  | "gitlab"
  | "standard_webhooks"
  | "generic"

export type BotWebhookSecretMode = "generated" | "external" | "optional" | "none"

export interface BotWebhookProviderMeta {
  id: BotWebhookProvider
  label: string
  category: BotTriggerCategory
  transport: BotTriggerTransport
  supportsGroups: boolean
  shortDescription: string
  defaultNamePlaceholder: string
  protocol: BotWebhookProtocol
  secretMode: BotWebhookSecretMode
  secretLabel: string
  secretPlaceholder: string
  setupSteps: readonly string[]
}

export const BOT_WEBHOOK_PROVIDER_META: Record<BotWebhookProvider, BotWebhookProviderMeta> = {
  telegram: {
    id: "telegram",
    label: "Telegram",
    category: "im",
    transport: "cloud_webhook",
    supportsGroups: true,
    shortDescription: "Direct messages and @mentions in Telegram groups",
    defaultNamePlaceholder: "e.g. Telegram",
    protocol: "telegram",
    secretMode: "none",
    secretLabel: "Bot Token",
    secretPlaceholder: "123456789:AA...",
    setupSteps: [
      "Open @BotFather in Telegram and run /newbot to create a bot.",
      "Copy the token BotFather sends you and paste it here.",
      "Alook finishes connecting automatically — you can message your bot right away.",
    ],
  },
  feishu: {
    id: "feishu",
    label: "Feishu",
    category: "im",
    transport: "cloud_webhook",
    supportsGroups: true,
    shortDescription: "Direct messages and @mentions in Feishu",
    defaultNamePlaceholder: "e.g. Feishu",
    protocol: "feishu",
    secretMode: "none",
    secretLabel: "App Secret",
    secretPlaceholder: "Paste Feishu App Secret",
    setupSteps: [
      "In Feishu Open Platform, create a Custom App and copy its App ID and App Secret.",
      "Under Events & Callbacks, choose HTTP Callback and paste the Event Callback URL from Alook.",
      "Subscribe to im.message.receive_v1, enable Bot capability, and publish the app version.",
    ],
  },
  lark: {
    id: "lark",
    label: "Lark",
    category: "im",
    transport: "cloud_webhook",
    supportsGroups: true,
    shortDescription: "Direct messages and @mentions in Lark",
    defaultNamePlaceholder: "e.g. Lark",
    protocol: "feishu",
    secretMode: "none",
    secretLabel: "App Secret",
    secretPlaceholder: "Paste Lark App Secret",
    setupSteps: [
      "In Lark Open Platform, create a Custom App and copy its App ID and App Secret.",
      "Under Events & Callbacks, choose HTTP Callback and paste the Event Callback URL from Alook.",
      "Subscribe to im.message.receive_v1, enable Bot capability, and publish the app version.",
    ],
  },
  slack: {
    id: "slack",
    label: "Slack",
    category: "im",
    transport: "cloud_webhook",
    supportsGroups: true,
    shortDescription: "Direct messages, @mentions, and threaded replies in Slack",
    defaultNamePlaceholder: "e.g. Slack",
    protocol: "slack",
    secretMode: "external",
    secretLabel: "Signing Secret",
    secretPlaceholder: "Paste Slack Signing Secret",
    setupSteps: [
      "In Slack App → Basic Information, copy the Signing Secret; in OAuth & Permissions, copy the Bot User OAuth Token (xoxb-...) with chat:write, app_mentions:read, im:history, and files:read / files:write scopes.",
      "Save them here, then open Event Subscriptions in Slack and paste the Trigger link.",
      "Subscribe to app_mention and message.im events and save.",
    ],
  },
  wechat: {
    id: "wechat",
    label: "WeChat",
    category: "im",
    transport: "daemon_poll",
    supportsGroups: false,
    shortDescription: "1:1 direct messages via personal WeChat on your machine",
    defaultNamePlaceholder: "e.g. WeChat",
    protocol: "wechat",
    secretMode: "none",
    secretLabel: "QR Login",
    secretPlaceholder: "",
    setupSteps: [
      "Make sure your bot's machine is online.",
      "Generate a QR code and scan it with WeChat on your phone to connect.",
      "Send a 1:1 message to the linked WeChat bot to chat.",
    ],
  },
  gmail: {
    id: "gmail",
    label: "Gmail",
    category: "email",
    transport: "daemon_poll",
    supportsGroups: false,
    shortDescription: "Owner Gmail inbox sync, drafts, and policy-gated replies on your machine",
    defaultNamePlaceholder: "e.g. Work Gmail",
    protocol: "gmail",
    secretMode: "none",
    secretLabel: "App Password",
    secretPlaceholder: "xxxx xxxx xxxx xxxx",
    setupSteps: [
      "Open your Google Account (myaccount.google.com) → Security, and turn on 2-Step Verification if it isn't on yet.",
      'In the Google Account search bar at the top, search "App passwords" (or go directly to myaccount.google.com/apppasswords).',
      'Type "Alook" as the app name, click Create, and copy the 16-letter code Google shows.',
      "Paste the 16-letter code below (spaces are fine). Your computer must be online — Alook saves the code only on your machine.",
    ],
  },
  github: {
    id: "github",
    label: "GitHub",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "CI runs, PR reviews, issues, and releases",
    defaultNamePlaceholder: "e.g. alook CI",
    protocol: "github",
    secretMode: "generated",
    secretLabel: "Verification key",
    secretPlaceholder: "whsec_...",
    setupSteps: [
      "In GitHub, open repository Settings → Webhooks → Add webhook.",
      "Paste the Trigger link into Payload URL, pick application/json, and paste the Verification key into Secret.",
      "Pick the GitHub events you want and save.",
    ],
  },
  linear: {
    id: "linear",
    label: "Linear",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Issues, comments, and project updates",
    defaultNamePlaceholder: "e.g. Product issues",
    protocol: "linear",
    secretMode: "external",
    secretLabel: "Verification key",
    secretPlaceholder: "lin_wh_...",
    setupSteps: [
      "In Linear, open Settings → API → Webhooks → New webhook.",
      "Paste the Trigger link, pick the events you want, and create it.",
      "Copy the key Linear gives you and paste it here to finish setup.",
    ],
  },
  sentry: {
    id: "sentry",
    label: "Sentry",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Production errors and alert rules",
    defaultNamePlaceholder: "e.g. Prod errors",
    protocol: "sentry",
    secretMode: "external",
    secretLabel: "Verification key",
    secretPlaceholder: "Paste Sentry Client Secret",
    setupSteps: [
      "In Sentry, open Settings → Developer Settings → Custom Integrations.",
      "Paste the Trigger link and turn on the alerts or issues you want.",
      "Copy the Client Secret from Sentry and paste it here to finish setup.",
    ],
  },
  stripe: {
    id: "stripe",
    label: "Stripe",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Payments, subscriptions, and disputes",
    defaultNamePlaceholder: "e.g. Billing alerts",
    protocol: "stripe",
    secretMode: "external",
    secretLabel: "Verification key",
    secretPlaceholder: "whsec_...",
    setupSteps: [
      "In Stripe Dashboard, open Developers → Webhooks → Add destination.",
      "Paste the Trigger link and pick the billing events you want.",
      "Copy the key (whsec_...) Stripe gives you and paste it here to finish setup.",
    ],
  },
  vercel: {
    id: "vercel",
    label: "Vercel",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Deployment status and build failures",
    defaultNamePlaceholder: "e.g. Web deploys",
    protocol: "vercel",
    secretMode: "external",
    secretLabel: "Verification key",
    secretPlaceholder: "Paste Vercel key",
    setupSteps: [
      "In Vercel, open Team Settings → Webhooks → Create Webhook.",
      "Paste the Trigger link, pick the events you want, and create it.",
      "Copy the key Vercel shows and paste it here to finish setup.",
    ],
  },
  gitlab: {
    id: "gitlab",
    label: "GitLab",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Merge requests, pipelines, and issues",
    defaultNamePlaceholder: "e.g. GitLab CI",
    protocol: "gitlab",
    secretMode: "generated",
    secretLabel: "Verification key",
    secretPlaceholder: "whsec_...",
    setupSteps: [
      "In GitLab, open project Settings → Webhooks → Add new webhook.",
      "Paste the Trigger link into URL and the Verification key into Secret token.",
      "Pick the triggers you want and save.",
    ],
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Batch jobs, responses, and fine-tuning",
    defaultNamePlaceholder: "e.g. OpenAI jobs",
    protocol: "standard_webhooks",
    secretMode: "external",
    secretLabel: "Verification key",
    secretPlaceholder: "whsec_...",
    setupSteps: [
      "In OpenAI Platform, open Settings → Webhooks → Create.",
      "Paste the Trigger link and pick the events you want.",
      "Copy the key (whsec_...) OpenAI gives you and paste it here to finish setup.",
    ],
  },
  resend: {
    id: "resend",
    label: "Resend",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Email deliveries, bounces, and inbound mail",
    defaultNamePlaceholder: "e.g. Email bounces",
    protocol: "standard_webhooks",
    secretMode: "external",
    secretLabel: "Verification key",
    secretPlaceholder: "whsec_...",
    setupSteps: [
      "In Resend Dashboard, open Webhooks → Add Webhook.",
      "Paste the Trigger link and pick the email events you want.",
      "Copy the key (whsec_...) Resend gives you and paste it here to finish setup.",
    ],
  },
  clerk: {
    id: "clerk",
    label: "Clerk",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "User sign-ups, sessions, and org events",
    defaultNamePlaceholder: "e.g. User signups",
    protocol: "standard_webhooks",
    secretMode: "external",
    secretLabel: "Verification key",
    secretPlaceholder: "whsec_...",
    setupSteps: [
      "In Clerk Dashboard, open Configure → Webhooks → Add Endpoint.",
      "Paste the Trigger link and pick the user or org events you want.",
      "Copy the key (whsec_...) Clerk gives you and paste it here to finish setup.",
    ],
  },
  polar: {
    id: "polar",
    label: "Polar",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Orders, subscriptions, and benefits",
    defaultNamePlaceholder: "e.g. Polar orders",
    protocol: "standard_webhooks",
    secretMode: "external",
    secretLabel: "Verification key",
    secretPlaceholder: "whsec_...",
    setupSteps: [
      "In Polar Dashboard, open Settings → Webhooks → Add Endpoint.",
      "Paste the Trigger link and pick the events you want.",
      "Copy the key (whsec_...) Polar gives you and paste it here to finish setup.",
    ],
  },
  cloudflare: {
    id: "cloudflare",
    label: "Cloudflare",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Workers, Pages, and account alerts",
    defaultNamePlaceholder: "e.g. Cloudflare alerts",
    protocol: "generic",
    secretMode: "optional",
    secretLabel: "Verification key",
    secretPlaceholder: "Optional key",
    setupSteps: [
      "In Cloudflare Dashboard, open Notifications → Destinations → Webhooks.",
      "Paste the Trigger link (and the key if you turned on protection).",
      "Attach it to any Cloudflare alert policy.",
    ],
  },
  grafana: {
    id: "grafana",
    label: "Grafana",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Alerting rules and incident alerts",
    defaultNamePlaceholder: "e.g. Grafana alerts",
    protocol: "generic",
    secretMode: "optional",
    secretLabel: "Verification key",
    secretPlaceholder: "Optional key",
    setupSteps: [
      "In Grafana, open Alerting → Contact points → Add contact point (Webhook).",
      "Paste the Trigger link (add the key as a Bearer token if protected).",
      "Save and route your alert rules to this contact point.",
    ],
  },
  datadog: {
    id: "datadog",
    label: "Datadog",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Monitors, SLOs, and infra alerts",
    defaultNamePlaceholder: "e.g. Datadog monitors",
    protocol: "generic",
    secretMode: "optional",
    secretLabel: "Verification key",
    secretPlaceholder: "Optional key",
    setupSteps: [
      "In Datadog, open Integrations → Webhooks → New.",
      "Paste the Trigger link (add X-Webhook-Secret header if protected).",
      "Mention this integration in any Datadog monitor.",
    ],
  },
  n8n: {
    id: "n8n",
    label: "n8n",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Workflow automations and triggers",
    defaultNamePlaceholder: "e.g. n8n workflow",
    protocol: "generic",
    secretMode: "optional",
    secretLabel: "Verification key",
    secretPlaceholder: "Optional key",
    setupSteps: [
      "Add an HTTP Request node (POST) in your n8n workflow.",
      "Paste the Trigger link and send your message or data in the body.",
      "If protected, include the key in X-Webhook-Secret or Authorization: Bearer.",
    ],
  },
  generic: {
    id: "generic",
    label: "Custom app",
    category: "webhook",
    transport: "cloud_webhook",
    supportsGroups: false,
    shortDescription: "Zapier, Make, scripts, or any custom app",
    defaultNamePlaceholder: "e.g. Deploy alert",
    protocol: "generic",
    secretMode: "optional",
    secretLabel: "Verification key",
    secretPlaceholder: "Optional key",
    setupSteps: [
      "Send a POST request with text or JSON to the Trigger link.",
      "If you turned on a key, send it in X-Webhook-Secret or Authorization: Bearer.",
    ],
  },
}

export const BotWebhookDeliveryStatusSchema = z.enum(BOT_WEBHOOK_DELIVERY_STATUSES)
export type BotWebhookDeliveryStatus = z.infer<typeof BotWebhookDeliveryStatusSchema>

export { BotWebhookEventFilterSchema, matchesWebhookEventFilter }

const SigningSecretInputSchema = z
  .string()
  .trim()
  .min(BOT_WEBHOOK_SECRET_MIN_LENGTH, `Verification key must be at least ${BOT_WEBHOOK_SECRET_MIN_LENGTH} characters`)
  .max(BOT_WEBHOOK_SECRET_MAX_LENGTH, `Verification key must be at most ${BOT_WEBHOOK_SECRET_MAX_LENGTH} characters`)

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
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).nullable().optional(),
  outboundPolicy: EmailOutboundPolicySchema.nullable().optional(),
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
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).nullable().optional(),
  outboundPolicy: EmailOutboundPolicySchema.nullable().optional(),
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

export const BotWebhookCreateSchema = z.strictObject({
  name: z.string().trim().min(1, "Name is required").max(BOT_WEBHOOK_NAME_MAX_LENGTH),
  provider: BotWebhookProviderSchema,
  eventFilter: BotWebhookEventFilterSchema.nullable().optional(),
  payloadFilter: BotWebhookPayloadFilterSchema.nullable().optional(),
  coalesce: BotWebhookCoalesceSchema.nullable().optional(),
  instruction: z.string().trim().max(BOT_WEBHOOK_INSTRUCTION_MAX_LENGTH).optional().default(""),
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
  accountEmail: StrictEmailAddressSchema.optional(),
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).optional(),
  outboundPolicy: EmailOutboundPolicySchema.optional(),
  readScope: EmailReadScopeSchema.optional(),
})
export type BotWebhookCreateInput = z.infer<typeof BotWebhookCreateSchema>

export const BotWebhookUpdateSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(BOT_WEBHOOK_NAME_MAX_LENGTH).optional(),
    enabled: z.boolean().optional(),
    eventFilter: BotWebhookEventFilterSchema.nullable().optional(),
    payloadFilter: BotWebhookPayloadFilterSchema.nullable().optional(),
    coalesce: BotWebhookCoalesceSchema.nullable().optional(),
    instruction: z.string().trim().max(BOT_WEBHOOK_INSTRUCTION_MAX_LENGTH).optional(),
    requireSecret: z.boolean().optional(),
    signingSecret: SigningSecretInputSchema.optional(),
    rotateCredentials: z.boolean().optional(),
    botToken: ImSecretFieldSchema.optional(),
    feishuRegion: BotImFeishuRegionSchema.optional(),
    feishuAppId: z.string().trim().min(1).max(128).optional(),
    feishuAppSecret: ImSecretFieldSchema.optional(),
    feishuVerificationToken: z.string().trim().max(256).optional(),
    feishuEncryptKey: z.string().trim().max(256).optional(),
    accessPolicy: BotImAccessPolicySchema.optional(),
    allowedSenders: BotImAllowedSendersSchema.optional(),
    requireMentionInGroups: z.boolean().optional(),
    regeneratePairingCode: z.boolean().optional(),
    accountEmail: StrictEmailAddressSchema.optional(),
    folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).optional(),
    outboundPolicy: EmailOutboundPolicySchema.optional(),
    readScope: EmailReadScopeSchema.optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.enabled !== undefined ||
      v.eventFilter !== undefined ||
      v.payloadFilter !== undefined ||
      v.coalesce !== undefined ||
      v.instruction !== undefined ||
      v.requireSecret !== undefined ||
      v.signingSecret !== undefined ||
      v.rotateCredentials === true ||
      v.botToken !== undefined ||
      v.feishuRegion !== undefined ||
      v.feishuAppId !== undefined ||
      v.feishuAppSecret !== undefined ||
      v.feishuVerificationToken !== undefined ||
      v.feishuEncryptKey !== undefined ||
      v.accessPolicy !== undefined ||
      v.allowedSenders !== undefined ||
      v.requireMentionInGroups !== undefined ||
      v.regeneratePairingCode === true ||
      v.accountEmail !== undefined ||
      v.folderOrLabel !== undefined ||
      v.outboundPolicy !== undefined ||
      v.readScope !== undefined,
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
})
export type BotWebhookListResponse = z.infer<typeof BotWebhookListResponseSchema>

export const BotWebhookDeliveriesResponseSchema = z.strictObject({
  deliveries: z.array(BotWebhookDeliverySchema),
})
export type BotWebhookDeliveriesResponse = z.infer<typeof BotWebhookDeliveriesResponseSchema>

export const BotWebhookTestResponseSchema = z.strictObject({
  delivery: BotWebhookDeliverySchema,
})
export type BotWebhookTestResponse = z.infer<typeof BotWebhookTestResponseSchema>

export const BotImAllowSenderRequestSchema = z.strictObject({
  senderId: ImAllowedSenderSchema,
})
export type BotImAllowSenderRequest = z.infer<typeof BotImAllowSenderRequestSchema>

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
  if (trimmed.startsWith(IM_REPLY_REF_PREFIX.telegram)) return "telegram"
  if (trimmed.startsWith(IM_REPLY_REF_PREFIX.feishu)) return "feishu"
  if (trimmed.startsWith(IM_REPLY_REF_PREFIX.lark)) return "lark"
  if (trimmed.startsWith(IM_REPLY_REF_PREFIX.slack)) return "slack"
  if (trimmed.startsWith(IM_REPLY_REF_PREFIX.wechat)) return "wechat"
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
