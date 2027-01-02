import {
  community_bots_webhook_provider_generic_label,
} from "#paraglide/messages/community_bots_webhook_provider_generic_label"
import {
  BOT_WEBHOOK_PROVIDER_LABELS,
  type BotWebhookProvider,
} from "@alook/shared/bot-webhook-providers"

export function getWebhookProviderLabel(provider: BotWebhookProvider): string {
  return provider === "generic"
    ? community_bots_webhook_provider_generic_label()
    : BOT_WEBHOOK_PROVIDER_LABELS[provider]
}
