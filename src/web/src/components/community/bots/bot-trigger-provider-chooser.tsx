"use client"

import {
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_PROVIDERS,
  type BotTriggerCategory,
  type BotWebhookProvider,
} from "@alook/shared"
import { ChevronLeft, ChevronRight } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { tid } from "@/lib/community/testids"
import { WebhookProviderIcon } from "./webhook-provider-icon"

const IM_PROVIDERS = BOT_WEBHOOK_PROVIDERS.filter(
  (provider) => BOT_WEBHOOK_PROVIDER_META[provider].category === "im",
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
        {category === "im" ? "Connect a messaging platform" : "Choose a source"}
      </h3>
      {disabled && disabledReason ? (
        <p className="text-xs leading-5 text-muted-foreground">{disabledReason}</p>
      ) : null}
    </div>
  )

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
                className="stagger-fade h-auto min-h-11 w-full justify-start gap-3 rounded-lg border border-border/50 px-3 py-2.5 text-left font-normal hover:border-foreground/20"
              >
                <WebhookProviderIcon provider={provider} className="size-5 shrink-0" />
                <span className="min-w-0 flex-1 whitespace-normal">
                  <span className="block text-sm font-medium text-foreground">{meta.label}</span>
                  <span className="block text-xs text-muted-foreground">{meta.shortDescription}</span>
                </span>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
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
              className="stagger-fade h-auto min-h-11 w-full justify-start gap-2 rounded-lg border border-border/50 px-3 py-2 text-left hover:border-foreground/20"
            >
              <WebhookProviderIcon provider={provider} className="size-4 shrink-0" />
              <span className="min-w-0 truncate">{meta.label}</span>
            </Button>
          )
        })}
      </div>

      <Separator />

      <Button
        type="button"
        variant="ghost"
        disabled={disabled}
        title={disabled ? disabledReason : undefined}
        data-testid={tid.botWebhookProviderSelect("generic")}
        onClick={() => onSelect("generic")}
        className="h-auto min-h-11 w-full justify-start gap-3 rounded-lg border border-border/50 px-3 py-2 text-left font-normal hover:border-foreground/20"
      >
        <WebhookProviderIcon provider="generic" className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 whitespace-normal">
          <span className="block text-sm font-medium text-foreground">{genericMeta.label}</span>
          <span className="block text-xs text-muted-foreground">{genericMeta.shortDescription}</span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </Button>
    </section>
  )
}
