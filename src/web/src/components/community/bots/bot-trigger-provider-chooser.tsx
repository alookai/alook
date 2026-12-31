"use client"

import {
  community_bots_local_trigger_chooser_desc,
} from "#paraglide/messages/community_bots_local_trigger_chooser_desc"
import { community_bots_local_trigger_title } from "#paraglide/messages/community_bots_local_trigger_title"
import {
  community_bots_local_triggers_info_local_only,
} from "#paraglide/messages/community_bots_local_triggers_info_local_only"
import { community_bots_trigger_coming_soon_badge } from "#paraglide/messages/community_bots_trigger_coming_soon_badge"
import { community_bots_trigger_connect_app } from "#paraglide/messages/community_bots_trigger_connect_app"
import { community_bots_trigger_connect_app_desc } from "#paraglide/messages/community_bots_trigger_connect_app_desc"
import { community_bots_trigger_connect_email_desc } from "#paraglide/messages/community_bots_trigger_connect_email_desc"
import {
  community_bots_trigger_connect_email_heading,
} from "#paraglide/messages/community_bots_trigger_connect_email_heading"
import { community_bots_trigger_connect_im_desc } from "#paraglide/messages/community_bots_trigger_connect_im_desc"
import {
  community_bots_trigger_connect_im_heading,
} from "#paraglide/messages/community_bots_trigger_connect_im_heading"
import {
  community_bots_trigger_outlook_coming_soon_title,
} from "#paraglide/messages/community_bots_trigger_outlook_coming_soon_title"
import { community_bots_trigger_outlook_desc } from "#paraglide/messages/community_bots_trigger_outlook_desc"
import { community_bots_trigger_outlook_name } from "#paraglide/messages/community_bots_trigger_outlook_name"
import { home_demo_triggers } from "#paraglide/messages/home_demo_triggers"
import {
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_PROVIDERS,
  type BotTriggerCategory,
  type BotWebhookProvider,
} from "@alook/shared"
import { ChevronLeft, Mail, Monitor } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { getWebhookProviderCopy, getWebhookProviderLabel } from "@/lib/community/bots/webhook-provider-copy"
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
  onSelectLocalTrigger,
  onCancel,
}: {
  category: BotTriggerCategory
  canGoBack: boolean
  disabled?: boolean
  disabledReason?: string
  onSelect: (provider: BotWebhookProvider) => void
  onSelectLocalTrigger?: () => void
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
          <span>{home_demo_triggers()}</span>
        </Button>
      ) : null}
      <h3 className="text-base font-medium">
        {category === "im"
          ? community_bots_trigger_connect_im_heading()
          : category === "email"
            ? community_bots_trigger_connect_email_heading()
            : community_bots_trigger_connect_app()}
      </h3>
      <p className="text-xs leading-5 text-muted-foreground">
        {category === "im"
          ? community_bots_trigger_connect_im_desc()
          : category === "email"
            ? community_bots_trigger_connect_email_desc()
            : community_bots_trigger_connect_app_desc()}
      </p>
      {disabled && disabledReason ? (
        <p className="text-xs leading-5 text-muted-foreground">{disabledReason}</p>
      ) : null}
    </div>
  )

  const renderProviderRow = (
    provider: BotWebhookProvider,
    { iconSize = "size-5", className = "" }: { iconSize?: string; className?: string } = {},
  ) => {
    const copy = getWebhookProviderCopy(provider)
    const rowClassName = [
      "h-auto min-h-11 w-full justify-start gap-3 rounded-xl px-3 py-2.5",
      "text-left font-normal hover:bg-accent/50",
      className,
    ]
      .filter(Boolean)
      .join(" ")
    return (
      <Button
        key={provider}
        type="button"
        variant="ghost"
        disabled={disabled}
        title={disabled ? disabledReason : undefined}
        data-testid={tid.botWebhookProviderSelect(provider)}
        onClick={() => onSelect(provider)}
        className={rowClassName}
      >
        <WebhookProviderIcon provider={provider} className={`${iconSize} shrink-0`} />
        <span className="min-w-0 flex-1 whitespace-normal">
          <span className="block text-sm font-medium text-foreground">{copy.label}</span>
          <span className="block text-xs text-muted-foreground">{copy.shortDescription}</span>
        </span>
      </Button>
    )
  }

  if (category === "email") {
    return (
      <section className="space-y-4">
        {header}
        <div className="space-y-2">
          {EMAIL_PROVIDERS.map((provider) =>
            renderProviderRow(provider, { className: "stagger-fade disabled:opacity-60" }),
          )}
          <Button
            type="button"
            variant="ghost"
            disabled
            title={community_bots_trigger_outlook_coming_soon_title()}
            className={
              "stagger-fade h-auto min-h-11 w-full justify-start gap-3 rounded-xl px-3 py-2.5 text-left font-normal " +
              "disabled:opacity-60"
            }
          >
            <Mail className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 whitespace-normal">
              <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                <span>{community_bots_trigger_outlook_name()}</span>
                <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                  {community_bots_trigger_coming_soon_badge()}
                </Badge>
              </span>
              <span className="block text-xs text-muted-foreground">
                {community_bots_trigger_outlook_desc()}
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
          {IM_PROVIDERS.map((provider) => renderProviderRow(provider, { className: "stagger-fade" }))}
        </div>
      </section>
    )
  }

  return (
    <section className="space-y-4">
      {header}
      <div className="grid grid-cols-2 gap-2">
        {WEBHOOK_NAMED_PROVIDERS.map((provider) => {
          const label = getWebhookProviderLabel(provider)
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
              <span className="min-w-0 truncate">{label}</span>
            </Button>
          )
        })}
      </div>

      <div className="space-y-1.5">
        {renderProviderRow("generic", { iconSize: "size-4" })}
        {onSelectLocalTrigger ? (
          <Button
            type="button"
            variant="ghost"
            data-testid={tid.botWebhookProviderSelect("local")}
            onClick={onSelectLocalTrigger}
            className={[
              "h-auto min-h-11 w-full justify-start gap-3 rounded-xl px-3 py-2.5",
              "text-left font-normal hover:bg-accent/50",
            ].join(" ")}
          >
            <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 whitespace-normal">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm font-medium text-foreground">
                <span>{community_bots_local_trigger_title()}</span>
                <Badge variant="secondary" className="font-normal text-muted-foreground">
                  {community_bots_local_triggers_info_local_only()}
                </Badge>
              </span>
              <span className="block text-xs text-muted-foreground">
                {community_bots_local_trigger_chooser_desc()}
              </span>
            </span>
          </Button>
        ) : null}
      </div>
    </section>
  )
}
