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

function webhookProviderMeta(
  id: BotWebhookProvider,
  meta: Omit<
    BotWebhookProviderMeta,
    | "id"
    | "category"
    | "transport"
    | "supportsGroups"
    | "protocol"
    | "secretMode"
    | "secretLabel"
    | "secretPlaceholder"
  > &
    Partial<
      Pick<
        BotWebhookProviderMeta,
        | "category"
        | "transport"
        | "supportsGroups"
        | "protocol"
        | "secretMode"
        | "secretLabel"
        | "secretPlaceholder"
      >
    >,
): BotWebhookProviderMeta {
  const secretMode = meta.secretMode ?? "external"
  return {
    id,
    category: meta.category ?? "webhook",
    transport: meta.transport ?? "cloud_webhook",
    supportsGroups: meta.supportsGroups ?? false,
    protocol: meta.protocol ?? (id as BotWebhookProtocol),
    secretMode,
    secretLabel: meta.secretLabel ?? "Security key",
    secretPlaceholder: meta.secretPlaceholder ?? (secretMode === "optional" ? "Optional key" : "whsec_..."),
    label: meta.label,
    shortDescription: meta.shortDescription,
    defaultNamePlaceholder: meta.defaultNamePlaceholder,
    setupSteps: meta.setupSteps,
  }
}

const PASTE_SECRET_STEP = "Copy the secret key it gives you and paste it below."

function feishuFamilyMeta(id: "feishu" | "lark", label: string): BotWebhookProviderMeta {
  return webhookProviderMeta(id, {
    label,
    category: "im",
    supportsGroups: true,
    shortDescription: `Direct messages and @mentions in ${label}`,
    defaultNamePlaceholder: `e.g. ${label}`,
    protocol: "feishu",
    secretMode: "none",
    secretLabel: "App Secret",
    secretPlaceholder: `Paste ${label} App Secret`,
    setupSteps: [
      `In ${label} Open Platform, create a Custom App and copy its App ID and App Secret.`,
      "Under Events & Callbacks, choose HTTP Callback and paste the Trigger link from Alook.",
      "Turn on receiving messages (im.message.receive_v1), enable Bot capability, and publish the app.",
    ],
  })
}

export const BOT_WEBHOOK_PROVIDER_META: Record<BotWebhookProvider, BotWebhookProviderMeta> = {
  telegram: webhookProviderMeta("telegram", {
    label: "Telegram",
    category: "im",
    supportsGroups: true,
    shortDescription: "Direct messages and @mentions in Telegram groups",
    defaultNamePlaceholder: "e.g. Telegram",
    secretMode: "none",
    secretLabel: "Bot Token",
    secretPlaceholder: "123456789:AA...",
    setupSteps: [
      "Open @BotFather in Telegram and run /newbot to create a bot.",
      "Copy the token BotFather sends you and paste it here.",
      "Alook finishes connecting automatically — you can message your bot right away.",
    ],
  }),
  feishu: feishuFamilyMeta("feishu", "Feishu"),
  lark: feishuFamilyMeta("lark", "Lark"),
  slack: webhookProviderMeta("slack", {
    label: "Slack",
    category: "im",
    supportsGroups: true,
    shortDescription: "Direct messages, @mentions, and threaded replies in Slack",
    defaultNamePlaceholder: "e.g. Slack",
    secretLabel: "Signing Secret",
    secretPlaceholder: "Paste Slack Signing Secret",
    setupSteps: [
      "In your Slack app, copy the Signing Secret (under Basic Information) and the Bot User OAuth Token " +
        "(under OAuth & Permissions) with permissions to read/send messages and files " +
        "(chat:write, app_mentions:read, im:history, files:read, files:write).",
      "Save them here, then open Event Subscriptions in Slack and paste the Trigger link.",
      "Turn on app_mention (when @mentioned) and message.im (direct messages), then save.",
    ],
  }),
  wechat: webhookProviderMeta("wechat", {
    label: "WeChat",
    category: "im",
    transport: "daemon_poll",
    shortDescription: "1:1 direct messages via personal WeChat on your machine",
    defaultNamePlaceholder: "e.g. WeChat",
    secretMode: "none",
    secretLabel: "QR Login",
    secretPlaceholder: "",
    setupSteps: [
      "Make sure your bot's machine is online.",
      "Generate a QR code and scan it with WeChat on your phone to connect.",
      "Send a 1:1 message to the linked WeChat bot to chat.",
    ],
  }),
  gmail: webhookProviderMeta("gmail", {
    label: "Gmail",
    category: "email",
    transport: "daemon_poll",
    shortDescription: "Selected emails, drafts, and approval-based replies on your computer",
    defaultNamePlaceholder: "e.g. Work Gmail",
    secretMode: "none",
    secretLabel: "App Password",
    secretPlaceholder: "xxxx xxxx xxxx xxxx",
    setupSteps: [
      "Open your Google Account (myaccount.google.com) → Security, and turn on 2-Step Verification if it isn't on yet.",
      'In the Google Account search bar at the top, search "App passwords" ' +
        "(or go directly to myaccount.google.com/apppasswords).",
      'Type "Alook" as the app name, click Create, and copy the 16-letter code Google shows.',
      "Paste the 16-letter code below (spaces are fine). Your computer must be online — " +
        "Alook saves the code only on your computer.",
    ],
  }),
  github: webhookProviderMeta("github", {
    label: "GitHub",
    shortDescription: "Automated checks, pull requests, issues, and releases",
    defaultNamePlaceholder: "e.g. alook CI",
    secretMode: "generated",
    setupSteps: [
      "In GitHub, open repository Settings → Webhooks → Add webhook.",
      "Paste the Trigger link into Payload URL, choose JSON (application/json), " +
        "and paste the Security key into Secret.",
      "Pick the GitHub events you want and save.",
    ],
  }),
  linear: webhookProviderMeta("linear", {
    label: "Linear",
    shortDescription: "Issues, comments, and project updates",
    defaultNamePlaceholder: "e.g. Product issues",
    secretPlaceholder: "lin_wh_...",
    setupSteps: [
      "In Linear, open Settings → API → Webhooks → New webhook.",
      "Paste the Trigger link, pick the events you want, and create it.",
      PASTE_SECRET_STEP,
    ],
  }),
  sentry: webhookProviderMeta("sentry", {
    label: "Sentry",
    shortDescription: "Production errors and alert rules",
    defaultNamePlaceholder: "e.g. Prod errors",
    secretPlaceholder: "Paste Sentry Client Secret",
    setupSteps: [
      "In Sentry, open Settings → Developer Settings → Custom Integrations.",
      "Paste the Trigger link and turn on the alerts or issues you want.",
      "Copy the Client Secret Sentry gives you and paste it below.",
    ],
  }),
  stripe: webhookProviderMeta("stripe", {
    label: "Stripe",
    shortDescription: "Payments, subscriptions, and disputes",
    defaultNamePlaceholder: "e.g. Billing alerts",
    setupSteps: [
      "In Stripe Dashboard, open Developers → Webhooks → Add destination.",
      "Paste the Trigger link and pick the billing events you want.",
      PASTE_SECRET_STEP,
    ],
  }),
  vercel: webhookProviderMeta("vercel", {
    label: "Vercel",
    shortDescription: "Deployment status and build failures",
    defaultNamePlaceholder: "e.g. Web deploys",
    secretPlaceholder: "Paste Vercel key",
    setupSteps: [
      "In Vercel, open Team Settings → Webhooks → Create Webhook.",
      "Paste the Trigger link, pick the events you want, and create it.",
      PASTE_SECRET_STEP,
    ],
  }),
  gitlab: webhookProviderMeta("gitlab", {
    label: "GitLab",
    shortDescription: "Merge requests, pipelines, and issues",
    defaultNamePlaceholder: "e.g. GitLab CI",
    secretMode: "generated",
    setupSteps: [
      "In GitLab, open project Settings → Webhooks → Add new webhook.",
      "Paste the Trigger link into URL and the Security key into Secret token.",
      "Pick the events you want and save.",
    ],
  }),
  openai: webhookProviderMeta("openai", {
    label: "OpenAI",
    shortDescription: "Batch jobs, responses, and fine-tuning",
    defaultNamePlaceholder: "e.g. OpenAI jobs",
    protocol: "standard_webhooks",
    setupSteps: [
      "In OpenAI Platform, open Settings → Webhooks → Create.",
      "Paste the Trigger link and pick the events you want.",
      PASTE_SECRET_STEP,
    ],
  }),
  resend: webhookProviderMeta("resend", {
    label: "Resend",
    shortDescription: "Email deliveries, bounces, and inbound mail",
    defaultNamePlaceholder: "e.g. Email bounces",
    protocol: "standard_webhooks",
    setupSteps: [
      "In Resend Dashboard, open Webhooks → Add Webhook.",
      "Paste the Trigger link and pick the email events you want.",
      PASTE_SECRET_STEP,
    ],
  }),
  clerk: webhookProviderMeta("clerk", {
    label: "Clerk",
    shortDescription: "User sign-ups, sessions, and org events",
    defaultNamePlaceholder: "e.g. User signups",
    protocol: "standard_webhooks",
    setupSteps: [
      "In Clerk Dashboard, open Configure → Webhooks → Add Endpoint.",
      "Paste the Trigger link and pick the user or org events you want.",
      PASTE_SECRET_STEP,
    ],
  }),
  polar: webhookProviderMeta("polar", {
    label: "Polar",
    shortDescription: "Orders, subscriptions, and benefits",
    defaultNamePlaceholder: "e.g. Polar orders",
    protocol: "standard_webhooks",
    setupSteps: [
      "In Polar Dashboard, open Settings → Webhooks → Add Endpoint.",
      "Paste the Trigger link and pick the events you want.",
      PASTE_SECRET_STEP,
    ],
  }),
  cloudflare: webhookProviderMeta("cloudflare", {
    label: "Cloudflare",
    shortDescription: "Workers, Pages, and account alerts",
    defaultNamePlaceholder: "e.g. Cloudflare alerts",
    protocol: "generic",
    secretMode: "optional",
    setupSteps: [
      "In Cloudflare Dashboard, open Notifications → Destinations → Webhooks.",
      "Paste the Trigger link (and the Security key if you turned on protection).",
      "Attach it to any Cloudflare alert policy.",
    ],
  }),
  grafana: webhookProviderMeta("grafana", {
    label: "Grafana",
    shortDescription: "Alerting rules and incident alerts",
    defaultNamePlaceholder: "e.g. Grafana alerts",
    protocol: "generic",
    secretMode: "optional",
    setupSteps: [
      "In Grafana, open Alerting → Contact points → Add contact point (Webhook).",
      "Paste the Trigger link (include the Security key as a Bearer token if protected).",
      "Save and route your alert rules to this contact point.",
    ],
  }),
  datadog: webhookProviderMeta("datadog", {
    label: "Datadog",
    shortDescription: "Monitors, uptime goals, and server alerts",
    defaultNamePlaceholder: "e.g. Datadog monitors",
    protocol: "generic",
    secretMode: "optional",
    setupSteps: [
      "In Datadog, open Integrations → Webhooks → New.",
      "Paste the Trigger link (include the Security key in the X-Webhook-Secret header if protected).",
      "Mention this integration in any Datadog monitor.",
    ],
  }),
  n8n: webhookProviderMeta("n8n", {
    label: "n8n",
    shortDescription: "Workflow automations and alerts",
    defaultNamePlaceholder: "e.g. n8n workflow",
    protocol: "generic",
    secretMode: "optional",
    setupSteps: [
      "Add an HTTP Request step (POST) in your n8n workflow.",
      "Paste the Trigger link and send your message or data in the request body.",
      "If you turned on a Security key, include it in the header (X-Webhook-Secret or Authorization: Bearer).",
    ],
  }),
  generic: webhookProviderMeta("generic", {
    label: "Custom app",
    shortDescription: "Zapier, Make, scripts, or any custom app",
    defaultNamePlaceholder: "e.g. Deploy alert",
    secretMode: "optional",
    setupSteps: [
      "Send a web request (POST) with text or JSON to the Trigger link.",
      "If you turned on a Security key, include it in the header (X-Webhook-Secret or Authorization: Bearer).",
    ],
  }),
}
