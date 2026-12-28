"use client"

import {
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_PROVIDERS,
  type BotTriggerCategory,
  type BotWebhookProvider,
} from "@alook/shared"
import { ChevronLeft, Mail } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { tid } from "@/lib/community/testids"
import { WebhookProviderIcon } from "./webhook-provider-icon"

const IM_PROVIDERS = BOT_WEBHOOK_PROVIDERS.filter(
  (provider) => BOT_WEBHOOK_PROVIDER_META[provider].category === "im",
)
const EMAIL_PROVIDERS = BOT_WEBHOOK_PROVIDERS.filter(
  (provider) => BOT_WEBHOOK_PROVIDER_META[provider].category === "email",
)
const WEBHOOK_NAMED_PROVIDERS = BOT_WEBHOOK_PROVIDERS.filter(
  (provider) =>
    BOT_WEBHOOK_PROVIDER_META[provider].category === "webhook" && provider !== "generic",
)

export function BotTriggerProviderChooser({
  category,
  canGoBack,
  disabled = false,
  disabledReason,
  onSelect,
  onCancel,
}: {
  category: BotTriggerCategory
  canGoBack: boolean
  disabled?: boolean
  disabledReason?: string
  onSelect: (provider: BotWebhookProvider) => void
  onCancel: () => void
}) {
  const header = (
    <div className="space-y-2">
      {canGoBack ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 h-9 gap-1 text-muted-foreground hover:text-foreground sm:h-7"
          onClick={onCancel}
        >
          <ChevronLeft className="size-4" aria-hidden />
          Triggers
        </Button>
      ) : null}
      <h3 className="text-base font-medium">
        {category === "im"
          ? "Connect a messaging platform"
          : category === "email"
            ? "Connect an email account"
            : "Connect an app"}
      </h3>
      <p className="text-xs leading-5 text-muted-foreground">
        {category === "im"
          ? "Chat with your bot directly from Telegram, Feishu, Slack, or WeChat."
          : category === "email"
            ? "Let your bot read chosen emails, save drafts, and ask before sending."
            : "Let other apps notify your bot automatically when events happen."}
      </p>
      {disabled && disabledReason ? (
        <p className="text-xs leading-5 text-muted-foreground">{disabledReason}</p>
      ) : null}
    </div>
  )

  if (category === "email") {
    return (
      <section className="space-y-4">
        {header}
        <div className="space-y-2">
          {EMAIL_PROVIDERS.map((provider) => {
            const meta = BOT_WEBHOOK_PROVIDER_META[provider]
            return (
              <Button
                key={provider}
                type="button"
                variant="ghost"
                disabled={disabled}
                title={disabled ? disabledReason : undefined}
                data-testid={tid.botWebhookProviderSelect(provider)}
                onClick={() => onSelect(provider)}
                className="stagger-fade h-auto min-h-11 w-full justify-start gap-3 rounded-xl px-3 py-2.5 text-left font-normal hover:bg-accent/50 disabled:opacity-60"
              >
                <WebhookProviderIcon provider={provider} className="size-5 shrink-0" />
                <span className="min-w-0 flex-1 whitespace-normal">
                  <span className="block text-sm font-medium text-foreground">{meta.label}</span>
                  <span className="block text-xs text-muted-foreground">
                    {meta.shortDescription}
                  </span>
                </span>
              </Button>
            )
          })}
          <Button
            type="button"
            variant="ghost"
            disabled
            title="Outlook is coming soon"
            className="stagger-fade h-auto min-h-11 w-full justify-start gap-3 rounded-xl px-3 py-2.5 text-left font-normal disabled:opacity-60"
          >
            <Mail className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 whitespace-normal">
              <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                <span>Outlook</span>
                <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                  Coming soon
                </Badge>
              </span>
              <span className="block text-xs text-muted-foreground">
                Outlook inbox sync and draft replies are on the way.
              </span>
            </span>
          </Button>
        </div>
      </section>
    )
  }

  if (category === "im") {
    return (
      <section className="space-y-4">
        {header}
        <div className="space-y-2">
          {IM_PROVIDERS.map((provider) => {
            const meta = BOT_WEBHOOK_PROVIDER_META[provider]
            return (
              <Button
                key={provider}
                type="button"
                variant="ghost"
                disabled={disabled}
                title={disabled ? disabledReason : undefined}
                data-testid={tid.botWebhookProviderSelect(provider)}
                onClick={() => onSelect(provider)}
                className="stagger-fade h-auto min-h-11 w-full justify-start gap-3 rounded-xl px-3 py-2.5 text-left font-normal hover:bg-accent/50"
              >
                <WebhookProviderIcon provider={provider} className="size-5 shrink-0" />
                <span className="min-w-0 flex-1 whitespace-normal">
                  <span className="block text-sm font-medium text-foreground">{meta.label}</span>
                  <span className="block text-xs text-muted-foreground">{meta.shortDescription}</span>
                </span>
              </Button>
            )
          })}
        </div>
      </section>
    )
  }

  const genericMeta = BOT_WEBHOOK_PROVIDER_META.generic
  return (
    <section className="space-y-4">
      {header}
      <div className="grid grid-cols-2 gap-2">
        {WEBHOOK_NAMED_PROVIDERS.map((provider) => {
          const meta = BOT_WEBHOOK_PROVIDER_META[provider]
          return (
            <Button
              key={provider}
              type="button"
              variant="ghost"
              disabled={disabled}
              title={disabled ? disabledReason : undefined}
              data-testid={tid.botWebhookProviderSelect(provider)}
              onClick={() => onSelect(provider)}
              className="stagger-fade h-auto min-h-11 w-full justify-start gap-2 rounded-xl bg-muted/30 px-3 py-2.5 text-left hover:bg-accent/50"
            >
              <WebhookProviderIcon provider={provider} className="size-4 shrink-0" />
              <span className="min-w-0 truncate">{meta.label}</span>
            </Button>
          )
        })}
      </div>

      <Button
        type="button"
        variant="ghost"
        disabled={disabled}
        title={disabled ? disabledReason : undefined}
        data-testid={tid.botWebhookProviderSelect("generic")}
        onClick={() => onSelect("generic")}
        className="mt-2 h-auto min-h-11 w-full justify-start gap-3 rounded-xl px-3 py-2.5 text-left font-normal hover:bg-accent/50"
      >
        <WebhookProviderIcon provider="generic" className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 whitespace-normal">
          <span className="block text-sm font-medium text-foreground">{genericMeta.label}</span>
          <span className="block text-xs text-muted-foreground">{genericMeta.shortDescription}</span>
        </span>
      </Button>
    </section>
  )
}
