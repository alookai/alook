export const BOT_TRIGGER_CATEGORIES = ["webhook", "im", "email"] as const
export type BotTriggerCategory = (typeof BOT_TRIGGER_CATEGORIES)[number]

export const BOT_TRIGGER_TRANSPORTS = ["cloud_webhook", "daemon_poll"] as const
export type BotTriggerTransport = (typeof BOT_TRIGGER_TRANSPORTS)[number]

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

export type BotWebhookProvider = (typeof BOT_WEBHOOK_PROVIDERS)[number]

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

export const BOT_IM_FEISHU_REGIONS = ["cn", "global"] as const

const BOT_WEBHOOK_PROVIDER_SET: ReadonlySet<string> = new Set(BOT_WEBHOOK_PROVIDERS)

export const BOT_WEBHOOK_PROVIDER_LABELS: Readonly<Record<BotWebhookProvider, string>> = {
  telegram: "Telegram",
  feishu: "Feishu",
  lark: "Lark",
  slack: "Slack",
  wechat: "WeChat",
  gmail: "Gmail",
  github: "GitHub",
  linear: "Linear",
  sentry: "Sentry",
  stripe: "Stripe",
  vercel: "Vercel",
  gitlab: "GitLab",
  openai: "OpenAI",
  resend: "Resend",
  clerk: "Clerk",
  polar: "Polar",
  cloudflare: "Cloudflare",
  grafana: "Grafana",
  datadog: "Datadog",
  n8n: "n8n",
  generic: "Custom app",
}

export function isBotWebhookProvider(value: string): value is BotWebhookProvider {
  return BOT_WEBHOOK_PROVIDER_SET.has(value)
}
