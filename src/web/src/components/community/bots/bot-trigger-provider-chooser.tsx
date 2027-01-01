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
import { community_bots_trigger_more_apps } from "#paraglide/messages/community_bots_trigger_more_apps"
import { community_social_invite_more_count } from "#paraglide/messages/community_social_invite_more_count"
import {
  community_bots_trigger_outlook_coming_soon_title,
} from "#paraglide/messages/community_bots_trigger_outlook_coming_soon_title"
import { community_bots_trigger_outlook_desc } from "#paraglide/messages/community_bots_trigger_outlook_desc"
import { community_bots_trigger_outlook_name } from "#paraglide/messages/community_bots_trigger_outlook_name"
import { home_demo_triggers } from "#paraglide/messages/home_demo_triggers"
import { useState } from "react"
import {
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_PROVIDERS,
  type BotTriggerCategory,
  type BotWebhookProvider,
} from "@alook/shared"
import { ChevronLeft, Mail, Monitor } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { getWebhookProviderCopy } from "@/lib/community/bots/webhook-provider-copy"
import { tid } from "@/lib/community/testids"
import { DisclosureToggle } from "./bot-trigger-primitives"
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
const FEATURED_WEBHOOK_SET = new Set<BotWebhookProvider>(["github", "stripe", "sentry", "linear"])
const FEATURED_WEBHOOK_PROVIDERS = WEBHOOK_NAMED_PROVIDERS.filter((provider) => FEATURED_WEBHOOK_SET.has(provider))
const EXTRA_WEBHOOK_PROVIDERS = WEBHOOK_NAMED_PROVIDERS.filter((provider) => !FEATURED_WEBHOOK_SET.has(provider))

const CHOOSER_ROW_CLASS = [
  "h-auto min-h-11 w-full justify-start gap-3 rounded-xl bg-muted/35 px-3.5 py-2.5",
  "text-left font-normal transition-colors hover:bg-accent/55",
].join(" ")
const QUIET_PILL_CLASS = [
  "inline-flex shrink-0 items-center rounded-full bg-background/85 px-2 py-0.5",
  "text-xs leading-snug font-normal text-muted-foreground",
].join(" ")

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
  const [moreAppsOpen, setMoreAppsOpen] = useState(false)

  const header = (
    <div className="space-y-1.5">
      {canGoBack ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 h-11 gap-1 text-muted-foreground hover:text-foreground sm:h-7"
          onClick={onCancel}
        >
          <ChevronLeft className="size-4" aria-hidden />
          <span>{home_demo_triggers()}</span>
        </Button>
      ) : null}
      <h3 className="text-base leading-snug font-medium text-foreground">
        {category === "im"
          ? community_bots_trigger_connect_im_heading()
          : category === "email"
            ? community_bots_trigger_connect_email_heading()
            : community_bots_trigger_connect_app()}
      </h3>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {category === "im"
          ? community_bots_trigger_connect_im_desc()
          : category === "email"
            ? community_bots_trigger_connect_email_desc()
            : community_bots_trigger_connect_app_desc()}
      </p>
      {disabled && disabledReason ? (
        <p className="text-xs leading-relaxed text-muted-foreground">{disabledReason}</p>
      ) : null}
    </div>
  )

  const renderProviderRow = (provider: BotWebhookProvider) => {
    const copy = getWebhookProviderCopy(provider)
    return (
      <Button
        key={provider}
        type="button"
        variant="ghost"
        disabled={disabled}
        title={disabled ? disabledReason : undefined}
        data-testid={tid.botWebhookProviderSelect(provider)}
        onClick={() => onSelect(provider)}
        className={`${CHOOSER_ROW_CLASS} stagger-fade disabled:opacity-60`}
      >
        <WebhookProviderIcon provider={provider} className="size-5 shrink-0" />
        <span className="min-w-0 flex-1 space-y-0.5 whitespace-normal">
          <span className="block text-sm leading-snug font-medium text-foreground">{copy.label}</span>
          <span className="block text-xs leading-relaxed text-muted-foreground">{copy.shortDescription}</span>
        </span>
      </Button>
    )
  }

  if (category === "email") {
    return (
      <section className="space-y-5">
        {header}
        <div className="space-y-2">
          {EMAIL_PROVIDERS.map(renderProviderRow)}
          <Button
            type="button"
            variant="ghost"
            disabled
            title={community_bots_trigger_outlook_coming_soon_title()}
            className={`${CHOOSER_ROW_CLASS} stagger-fade disabled:opacity-60`}
          >
            <Mail className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 space-y-0.5 whitespace-normal">
              <span className="flex flex-wrap items-center gap-2 text-sm leading-snug font-medium text-foreground">
                <span>{community_bots_trigger_outlook_name()}</span>
                <span className={QUIET_PILL_CLASS}>{community_bots_trigger_coming_soon_badge()}</span>
              </span>
              <span className="block text-xs leading-relaxed text-muted-foreground">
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
      <section className="space-y-5">
        {header}
        <div className="space-y-2">{IM_PROVIDERS.map(renderProviderRow)}</div>
      </section>
    )
  }

  return (
    <section className="space-y-5">
      {header}
      <div className="space-y-2">
        {FEATURED_WEBHOOK_PROVIDERS.map(renderProviderRow)}
        {EXTRA_WEBHOOK_PROVIDERS.length > 0 ? (
          <div className="flex flex-col gap-2 pt-0.5">
            <DisclosureToggle
              open={moreAppsOpen}
              onToggle={() => setMoreAppsOpen((open) => !open)}
              label={community_bots_trigger_more_apps()}
              summary={community_social_invite_more_count({ count: EXTRA_WEBHOOK_PROVIDERS.length })}
            />
            {moreAppsOpen ? (
              <div className="space-y-2">{EXTRA_WEBHOOK_PROVIDERS.map(renderProviderRow)}</div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="space-y-2">
        {renderProviderRow("generic")}
        {onSelectLocalTrigger ? (
          <Button
            type="button"
            variant="ghost"
            data-testid={tid.botWebhookProviderSelect("local")}
            onClick={onSelectLocalTrigger}
            className={CHOOSER_ROW_CLASS}
          >
            <Monitor className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 space-y-0.5 whitespace-normal">
              <span
                className={
                  "flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm leading-snug font-medium text-foreground"
                }
              >
                <span>{community_bots_local_trigger_title()}</span>
                <span className={QUIET_PILL_CLASS}>
                  {community_bots_local_triggers_info_local_only()}
                </span>
              </span>
              <span className="block text-xs leading-relaxed text-muted-foreground">
                {community_bots_local_trigger_chooser_desc()}
              </span>
            </span>
          </Button>
        ) : null}
      </div>
    </section>
  )
}
