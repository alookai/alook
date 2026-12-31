import * as m from "#paraglide/messages"
import { BOT_WEBHOOK_PROVIDER_META, type BotWebhookProvider } from "@alook/shared"

export interface WebhookProviderCopy {
  readonly label: string
  readonly shortDescription: string
  readonly defaultNamePlaceholder: string
  readonly secretLabel: string
  readonly secretPlaceholder: string
  readonly setupSteps: readonly string[]
}

export function getWebhookProviderLabel(provider: BotWebhookProvider): string {
  return provider === "generic"
    ? m.community_bots_webhook_provider_generic_label()
    : BOT_WEBHOOK_PROVIDER_META[provider].label
}

function buildCopy(
  provider: BotWebhookProvider,
  shortDescription: string,
  defaultNamePlaceholder: string,
  setupSteps: readonly string[],
  secret?: { label?: string; placeholder?: string },
): WebhookProviderCopy {
  const base = BOT_WEBHOOK_PROVIDER_META[provider]
  return {
    label: getWebhookProviderLabel(provider),
    shortDescription,
    defaultNamePlaceholder,
    secretLabel: secret?.label ?? m.community_bots_webhook_security_key_label(),
    secretPlaceholder: secret?.placeholder ?? (
      base.secretMode === "optional"
        ? m.community_bots_webhook_provider_ph_optional_key()
        : base.secretPlaceholder
    ),
    setupSteps,
  }
}

function buildFeishuFamilyCopy(provider: "feishu" | "lark"): WebhookProviderCopy {
  const label = BOT_WEBHOOK_PROVIDER_META[provider].label
  return buildCopy(
    provider,
    m.community_bots_webhook_provider_desc_feishu_family({ provider: label }),
    m.community_bots_webhook_provider_name_ph_example({ example: label }),
    [
      m.community_bots_webhook_provider_step_feishu_1({ provider: label }),
      m.community_bots_webhook_provider_step_feishu_2(),
      m.community_bots_webhook_provider_step_feishu_3(),
    ],
    {
      label: m.community_bots_trigger_app_secret_label(),
      placeholder: m.community_bots_webhook_provider_ph_paste_feishu_secret({ provider: label }),
    },
  )
}

const PROVIDER_COPY_BUILDERS: Readonly<Record<BotWebhookProvider, () => WebhookProviderCopy>> = {
  telegram: () => buildCopy("telegram", m.community_bots_webhook_provider_desc_telegram(),
    m.community_bots_webhook_provider_name_ph_example({ example: "Telegram" }), [
      m.community_bots_webhook_provider_step_telegram_1(),
      m.community_bots_webhook_provider_step_telegram_2(),
      m.community_bots_webhook_provider_step_telegram_3(),
    ], { label: m.community_bots_trigger_bot_token_label() }),
  feishu: () => buildFeishuFamilyCopy("feishu"),
  lark: () => buildFeishuFamilyCopy("lark"),
  slack: () => buildCopy("slack", m.community_bots_webhook_provider_desc_slack(),
    m.community_bots_webhook_provider_name_ph_example({ example: "Slack" }), [
      m.community_bots_webhook_provider_step_slack_1(),
      m.community_bots_webhook_provider_step_slack_2(),
      m.community_bots_webhook_provider_step_slack_3(),
    ], {
      label: m.community_bots_trigger_signing_secret_label(),
      placeholder: m.community_bots_webhook_provider_ph_paste_slack_secret(),
    }),
  wechat: () => buildCopy("wechat", m.community_bots_webhook_provider_desc_wechat(),
    m.community_bots_webhook_provider_name_ph_example({ example: "WeChat" }), [
      m.community_bots_webhook_provider_step_wechat_1(),
      m.community_bots_webhook_provider_step_wechat_2(),
      m.community_bots_webhook_provider_step_wechat_3(),
    ], { label: m.community_bots_webhook_provider_secret_qr_login() }),
  gmail: () => buildCopy("gmail", m.community_bots_webhook_provider_desc_gmail(),
    m.community_bots_webhook_provider_name_ph_work_gmail(), [
      m.community_bots_webhook_provider_step_gmail_1(),
      m.community_bots_webhook_provider_step_gmail_2(),
      m.community_bots_webhook_provider_step_gmail_3(),
      m.community_bots_webhook_provider_step_gmail_4(),
    ], { label: m.community_bots_webhook_provider_secret_app_password() }),
  github: () => buildCopy("github", m.community_bots_webhook_provider_desc_github(),
    m.community_bots_webhook_provider_name_ph_github_ci(), [
      m.community_bots_webhook_provider_step_github_1(),
      m.community_bots_webhook_provider_step_github_2(),
      m.community_bots_webhook_provider_step_github_3(),
    ]),
  linear: () => buildCopy("linear", m.community_bots_webhook_provider_desc_linear(),
    m.community_bots_webhook_provider_name_ph_product_issues(), [
      m.community_bots_webhook_provider_step_linear_1(),
      m.community_bots_webhook_provider_step_linear_2(),
      m.community_bots_webhook_provider_step_paste_secret(),
    ]),
  sentry: () => buildCopy("sentry", m.community_bots_webhook_provider_desc_sentry(),
    m.community_bots_webhook_provider_name_ph_prod_errors(), [
      m.community_bots_webhook_provider_step_sentry_1(),
      m.community_bots_webhook_provider_step_sentry_2(),
      m.community_bots_webhook_provider_step_sentry_3(),
    ], { placeholder: m.community_bots_webhook_provider_ph_paste_sentry_secret() }),
  stripe: () => buildCopy("stripe", m.community_bots_webhook_provider_desc_stripe(),
    m.community_bots_webhook_provider_name_ph_billing_alerts(), [
      m.community_bots_webhook_provider_step_stripe_1(),
      m.community_bots_webhook_provider_step_stripe_2(),
      m.community_bots_webhook_provider_step_paste_secret(),
    ]),
  vercel: () => buildCopy("vercel", m.community_bots_webhook_provider_desc_vercel(),
    m.community_bots_webhook_provider_name_ph_web_deploys(), [
      m.community_bots_webhook_provider_step_vercel_1(),
      m.community_bots_webhook_provider_step_linear_2(),
      m.community_bots_webhook_provider_step_paste_secret(),
    ], { placeholder: m.community_bots_webhook_provider_ph_paste_vercel_key() }),
  gitlab: () => buildCopy("gitlab", m.community_bots_webhook_provider_desc_gitlab(),
    m.community_bots_webhook_provider_name_ph_gitlab_ci(), [
      m.community_bots_webhook_provider_step_gitlab_1(),
      m.community_bots_webhook_provider_step_gitlab_2(),
      m.community_bots_webhook_provider_step_gitlab_3(),
    ]),
  openai: () => buildCopy("openai", m.community_bots_webhook_provider_desc_openai(),
    m.community_bots_webhook_provider_name_ph_openai_jobs(), [
      m.community_bots_webhook_provider_step_openai_1(),
      m.community_bots_webhook_provider_step_paste_pick_events(),
      m.community_bots_webhook_provider_step_paste_secret(),
    ]),
  resend: () => buildCopy("resend", m.community_bots_webhook_provider_desc_resend(),
    m.community_bots_webhook_provider_name_ph_email_bounces(), [
      m.community_bots_webhook_provider_step_resend_1(),
      m.community_bots_webhook_provider_step_resend_2(),
      m.community_bots_webhook_provider_step_paste_secret(),
    ]),
  clerk: () => buildCopy("clerk", m.community_bots_webhook_provider_desc_clerk(),
    m.community_bots_webhook_provider_name_ph_user_signups(), [
      m.community_bots_webhook_provider_step_clerk_1(),
      m.community_bots_webhook_provider_step_clerk_2(),
      m.community_bots_webhook_provider_step_paste_secret(),
    ]),
  polar: () => buildCopy("polar", m.community_bots_webhook_provider_desc_polar(),
    m.community_bots_webhook_provider_name_ph_polar_orders(), [
      m.community_bots_webhook_provider_step_polar_1(),
      m.community_bots_webhook_provider_step_paste_pick_events(),
      m.community_bots_webhook_provider_step_paste_secret(),
    ]),
  cloudflare: () => buildCopy("cloudflare", m.community_bots_webhook_provider_desc_cloudflare(),
    m.community_bots_webhook_provider_name_ph_cloudflare_alerts(), [
      m.community_bots_webhook_provider_step_cloudflare_1(),
      m.community_bots_webhook_provider_step_cloudflare_2(),
      m.community_bots_webhook_provider_step_cloudflare_3(),
    ]),
  grafana: () => buildCopy("grafana", m.community_bots_webhook_provider_desc_grafana(),
    m.community_bots_webhook_provider_name_ph_grafana_alerts(), [
      m.community_bots_webhook_provider_step_grafana_1(),
      m.community_bots_webhook_provider_step_grafana_2(),
      m.community_bots_webhook_provider_step_grafana_3(),
    ]),
  datadog: () => buildCopy("datadog", m.community_bots_webhook_provider_desc_datadog(),
    m.community_bots_webhook_provider_name_ph_datadog_monitors(), [
      m.community_bots_webhook_provider_step_datadog_1(),
      m.community_bots_webhook_provider_step_datadog_2(),
      m.community_bots_webhook_provider_step_datadog_3(),
    ]),
  n8n: () => buildCopy("n8n", m.community_bots_webhook_provider_desc_n8n(),
    m.community_bots_webhook_provider_name_ph_n8n_workflow(), [
      m.community_bots_webhook_provider_step_n8n_1(),
      m.community_bots_webhook_provider_step_n8n_2(),
      m.community_bots_webhook_provider_step_optional_header(),
    ]),
  generic: () => buildCopy("generic", m.community_bots_webhook_provider_desc_generic(),
    m.community_bots_webhook_provider_name_ph_deploy_alert(), [
      m.community_bots_webhook_provider_step_generic_1(),
      m.community_bots_webhook_provider_step_optional_header(),
    ]),
}

export function getWebhookProviderCopy(provider: BotWebhookProvider): WebhookProviderCopy {
  return PROVIDER_COPY_BUILDERS[provider]()
}
