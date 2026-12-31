import * as m from "#paraglide/messages"
import { common_status_online } from "#paraglide/messages/common_status_online"
import { community_bots_card_chat_aria } from "#paraglide/messages/community_bots_card_chat_aria"
import { community_bots_card_chat_memory } from "#paraglide/messages/community_bots_card_chat_memory"
import { community_bots_card_chat_memory_aria } from "#paraglide/messages/community_bots_card_chat_memory_aria"
import { community_bots_card_model_applying_next } from "#paraglide/messages/community_bots_card_model_applying_next"
import { community_bots_card_model_selected } from "#paraglide/messages/community_bots_card_model_selected"
import { community_bots_card_model_using } from "#paraglide/messages/community_bots_card_model_using"
import { community_bots_card_status_unknown } from "#paraglide/messages/community_bots_card_status_unknown"
import {
  community_shell_daemon_update_status_offline,
} from "#paraglide/messages/community_shell_daemon_update_status_offline"
import type { MouseEvent, ReactNode } from "react"
import {
  currentModelObservation,
  formatModelLabel,
  isObservedModelMatchingSelection,
  type BotContextUsage,
} from "@alook/shared"
import { AgentAvatar } from "@/components/avatar"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Card } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { cn } from "@/lib/utils"
import { formatAwakeDuration } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import type { BotSummary } from "@/lib/community/bots/bots"
import { formatCompactTokens, formatExactTokens } from "./bot-token-usage-format"
import { PresenceStatus } from "../presence-status"

type BotCardData = Pick<BotSummary, "id" | "name" | "image" | "runtime" | "modelName" | "modelObservation" | "modelPending" | "lastRefreshContextAt">
  & Partial<Pick<BotSummary, "machineId" | "runtimeConfigRevision" | "reasoningEffort">>

const INTERACTIVE_DESCENDANT_SELECTOR =
  'button, a[href], input, select, textarea, [role="button"], [role="menuitem"], [role="link"], [role="dialog"], [data-bot-card-stop]'

function shouldActivateCardClick(event: MouseEvent<HTMLDivElement>): boolean {
  if (event.defaultPrevented || event.button !== 0) return false
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false

  const target = event.target
  if (!(target instanceof Node)) return false

  // React synthetic events from portaled popups (DropdownMenuContent, DialogContent,
  // TooltipContent) bubble through the React tree even when target is outside the card DOM.
  if (!event.currentTarget.contains(target)) return false

  const element = target instanceof Element ? target : target.parentElement
  const interactive = element?.closest(INTERACTIVE_DESCENDANT_SELECTOR)
  if (interactive && interactive !== event.currentTarget) return false

  const selection = typeof window !== "undefined" ? window.getSelection() : null
  if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
    return false
  }

  return true
}

function contextBarIndicatorClass(pct: number): string {
  if (pct >= 90) return "bg-destructive/85"
  if (pct >= 80) return "bg-warning/85"
  return "bg-foreground/35"
}

export function BotCardView({
  bot, online, statusKnown, statusLabel, statusAction, contextUsage, actions, onClick,
}: {
  bot: BotCardData
  online: boolean
  statusKnown: boolean
  statusLabel?: string
  statusAction?: ReactNode
  contextUsage?: BotContextUsage | null
  actions?: ReactNode
  onClick?: () => void
}) {
  const hasContext = online && contextUsage != null && Number.isFinite(contextUsage.used) && contextUsage.used > 0
  const hasContextLimit = hasContext && typeof contextUsage.limit === "number"
    && Number.isFinite(contextUsage.limit) && contextUsage.limit > 0
  const rawContextPct = hasContextLimit ? (contextUsage.used / contextUsage.limit!) * 100 : 0
  const clampedContextPct = Math.max(0, Math.min(100, rawContextPct))
  const displayContextPct = Math.min(100, Math.round(rawContextPct))
  const isContextCritical = hasContextLimit && displayContextPct >= 90
  const contextTitle = hasContext
    ? hasContextLimit
      ? m.community_bots_card_chat_memory_full({
          pct: displayContextPct,
          used: formatExactTokens(contextUsage.used),
          max: formatExactTokens(contextUsage.limit!),
        })
      : m.community_bots_card_chat_memory_tokens({
          used: formatExactTokens(contextUsage.used),
        })
    : undefined
  const observed = bot.machineId && bot.runtimeConfigRevision !== undefined
    ? currentModelObservation({ ...bot, machineId: bot.machineId, runtimeConfigRevision: bot.runtimeConfigRevision }, bot.modelObservation)
    : undefined
  const selected = formatModelLabel(bot.runtime, bot.modelName)
  const actual = formatModelLabel(bot.runtime, observed?.model ?? null)
  const pending = !actual && (bot.modelPending || bot.modelObservation !== undefined)
  const different = Boolean(
    actual &&
    selected &&
    !isObservedModelMatchingSelection(bot.runtime, observed?.model ?? null, bot.modelName, bot.reasoningEffort),
  )
  const label = actual ?? selected ?? m.community_settings_server_theme_default()
  const baseTitle = observed?.model
    ?? bot.modelName
    ?? m.community_bots_card_model_default_title({ runtime: runtimeLabel(bot.runtime) })
  const title = different
    ? m.community_bots_card_model_switching_title({
        actual: observed?.model ?? "",
        selected: bot.modelName ?? "",
      })
    : pending
      ? `${baseTitle} · ${community_bots_card_model_applying_next()}`
      : baseTitle
  const handleClick = onClick
    ? (event: MouseEvent<HTMLDivElement>) => {
        if (!shouldActivateCardClick(event)) return
        onClick()
      }
    : undefined
  const handlePrimaryButtonClick = onClick
    ? (event: MouseEvent<HTMLButtonElement>) => {
        if (event.defaultPrevented || event.button !== 0) return
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        const selection = typeof window !== "undefined" ? window.getSelection() : null
        if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) return
        onClick()
      }
    : undefined
  return (
    <Card
      data-shell="cassette"
      onClick={handleClick}
      className={cn(
        "relative @container flex flex-col gap-3 p-4",
        onClick && "cursor-pointer transition-colors hover:bg-accent/40 hover:ring-foreground/20 has-[[data-slot=bot-card-primary-action]:focus-visible]:ring-2 has-[[data-slot=bot-card-primary-action]:focus-visible]:ring-ring",
      )}
    >
      <div
        className={cn(
          "flex items-start justify-between gap-3",
          (different || hasContext)
            && "@max-md:grid @max-md:grid-cols-[auto_minmax(0,1fr)_auto] @max-md:gap-y-2",
        )}
      >
        <AgentAvatar name={bot.name} avatarUrl={bot.image} seed={bot.id} size={40} />
        <div
          className={cn(
            "flex min-w-0 flex-1 items-start justify-between gap-4",
            (different || hasContext) && "@max-md:contents",
          )}
        >
          <div className={cn("flex min-w-0 flex-1 flex-col gap-1", different && "@max-md:contents")}>
            <div
              className={cn(
                "flex min-h-6 min-w-0 flex-wrap items-center gap-2",
                different && "col-start-2 row-start-1 @max-md:self-center",
              )}
            >
              {onClick ? (
                <button
                  type="button"
                  data-slot="bot-card-primary-action"
                  title={bot.name}
                  aria-label={community_bots_card_chat_aria({ name: bot.name })}
                  onClick={handlePrimaryButtonClick}
                  className={cn(
                    "min-w-0 max-w-full cursor-pointer truncate rounded-sm text-left",
                    "text-base leading-6 font-medium text-foreground focus-visible:outline-none",
                  )}
                >
                  {bot.name}
                </button>
              ) : (
                <span
                  title={bot.name}
                  className="min-w-0 max-w-full truncate text-base leading-6 font-medium text-foreground"
                >
                  {bot.name}
                </span>
              )}
              <PresenceStatus
                online={online === true}
                known={statusKnown}
                label={
                  statusLabel ?? (
                    !statusKnown
                      ? community_bots_card_status_unknown()
                      : online
                        ? common_status_online()
                        : community_shell_daemon_update_status_offline()
                  )
                }
              />
              {statusAction ? (
                <span data-bot-card-stop="" className="inline-flex shrink-0 cursor-default">
                  {statusAction}
                </span>
              ) : null}
            </div>
            <span className={cn(
              "flex min-h-4 min-w-0 items-center gap-1.5 whitespace-nowrap text-xs leading-4 text-muted-foreground",
              (different || bot.lastRefreshContextAt) && "@max-md:gap-1",
              different
                && "col-start-2 col-span-2 row-start-2 @max-md:flex-wrap "
                + "@max-md:gap-x-1.5 @max-md:gap-y-1 @max-md:whitespace-normal",
            )}>
              <span className="flex shrink-0 items-center gap-1.5" title={runtimeLabel(bot.runtime)}>
                <ProviderLogo provider={bot.runtime} className="size-3.5 shrink-0" />
                <span className={cn(!different && pending && bot.lastRefreshContextAt && "@max-md:sr-only")}>
                  {runtimeLabel(bot.runtime)}
                </span>
              </span>
              <span aria-hidden className={cn("shrink-0", different && "@max-md:hidden")}>·</span>
              <span
                data-testid={tid.botCardModel}
                title={title}
                className={cn(
                  "flex min-w-0 items-center tabular-nums",
                  different
                    && "@max-md:order-3 @max-md:basis-full @max-md:flex-wrap @max-md:gap-x-3 @max-md:gap-y-0.5",
                )}
              >
                {different ? (
                  <>
                    <span className="inline-flex max-w-full min-w-0 items-center">
                      <span className="shrink-0 whitespace-pre">{`${community_bots_card_model_using()} `}</span>
                      <span className="min-w-0 truncate">{label}</span>
                    </span>
                    <span className="shrink-0 whitespace-pre @max-md:sr-only">{" · "}</span>
                    <span className="inline-flex max-w-full min-w-0 items-center">
                      <span className="shrink-0 whitespace-pre">{`${community_bots_card_model_selected()} `}</span>
                      <span className="min-w-0 truncate">{selected}</span>
                    </span>
                  </>
                ) : (
                  <>
                    <span className="min-w-0 truncate">{label}</span>
                    {pending && (
                      <span className="shrink-0 whitespace-pre">
                        {` · ${community_bots_card_model_applying_next()}`}
                      </span>
                    )}
                  </>
                )}
              </span>
              {bot.lastRefreshContextAt && (
                <>
                  <span aria-hidden className={cn("shrink-0", different && "@max-md:order-2")}>·</span>
                  <span className={cn("shrink-0 tabular-nums", different && "@max-md:order-2")}>
                    {formatAwakeDuration(bot.lastRefreshContextAt)}
                  </span>
                </>
              )}
            </span>
          </div>
          {hasContext ? (
            <div
              data-slot="bot-card-context"
              title={contextTitle}
              className={cn(
                "col-start-2 col-span-2 flex shrink-0 self-end items-center gap-1.5",
                "font-sans text-xs leading-4 tabular-nums",
                different ? "row-start-3" : "row-start-2",
              )}
            >
              <span className="text-2xs text-muted-foreground/70 @md:sr-only">
                {community_bots_card_chat_memory()}
              </span>
              <span
                data-slot="bot-card-context-value"
                className={cn(
                  "inline-flex h-4 items-baseline gap-0.5 whitespace-nowrap",
                  isContextCritical ? "font-medium text-destructive/80" : "text-muted-foreground",
                )}
              >
                {hasContextLimit ? (
                  <>
                    <span>{formatCompactTokens(contextUsage.used)}</span>
                    {" "}
                    <span className="opacity-50">/</span>
                    {" "}
                    <span>{formatCompactTokens(contextUsage.limit!)}</span>
                  </>
                ) : (
                  formatCompactTokens(contextUsage.used)
                )}
              </span>
            </div>
          ) : null}
        </div>
        {actions ? (
          <div
            data-bot-card-stop=""
            className={cn(
              "shrink-0 cursor-default",
              (different || hasContext) && "col-start-3 row-start-1",
            )}
          >
            {actions}
          </div>
        ) : null}
      </div>
      {hasContextLimit ? (
        <div
          data-slot="bot-card-context-bar"
          style={{ borderRadius: "inherit" }}
          className="pointer-events-none absolute inset-0 overflow-hidden"
        >
          <Progress
            value={clampedContextPct}
            aria-label={community_bots_card_chat_memory_aria()}
            className="absolute inset-x-0 bottom-0 flex-nowrap gap-0"
            trackClassName="h-0.75 rounded-none bg-foreground/8 shadow-none"
            indicatorClassName={cn("rounded-none", contextBarIndicatorClass(displayContextPct))}
          />
        </div>
      ) : null}
    </Card>
  )
}
