import type { KeyboardEvent, MouseEvent, ReactNode } from "react"
import { formatModelLabel } from "@alook/shared"
import { AgentAvatar } from "@/components/avatar"
import { ProviderLogo } from "@/components/provider-logo"
import { Card } from "@/components/ui/card"
import { cn } from "@/lib/utils"
import { formatAwakeDuration } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { runtimeLabel } from "@/lib/community/runtime-label"
import type { BotSummary } from "@/lib/community/bots"
import { PresenceStatus } from "../presence-status"
import { BotTokenUsageHeatmap } from "./bot-token-usage-chart"
import type { UsageWindowDays } from "./bot-token-usage-model"

type BotCardData = Pick<BotSummary, "id" | "name" | "image" | "runtime" | "modelName" | "modelObservation" | "lastRefreshContextAt" | "usage">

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

export function BotCardView({ bot, online, statusKnown, statusLabel, statusAction, actions, onClick, usageWindowDays }: {
  bot: BotCardData
  online: boolean
  statusKnown: boolean
  statusLabel?: string
  statusAction?: ReactNode
  actions?: ReactNode
  onClick?: () => void
  usageWindowDays?: UsageWindowDays
}) {
  const modelName = bot.modelObservation?.model ?? bot.modelName ?? null
  const modelLabel = formatModelLabel(bot.runtime, modelName)
  const handleClick = onClick
    ? (event: MouseEvent<HTMLDivElement>) => {
        if (!shouldActivateCardClick(event)) return
        onClick()
      }
    : undefined
  const handleKeyDown = onClick
    ? (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || event.target !== event.currentTarget) return
        if (event.key !== "Enter" && event.key !== " ") return
        event.preventDefault()
        onClick()
      }
    : undefined
  return (
    <Card
      data-shell="cassette"
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-label={onClick ? `Chat with ${bot.name}` : undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      className={cn(
        "flex flex-col gap-3 p-4",
        onClick && "cursor-pointer transition-colors hover:bg-accent/40 hover:ring-foreground/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <AgentAvatar name={bot.name} avatarUrl={bot.image} seed={bot.id} size={40} />
        <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-2.5">
          <div className="flex min-w-0 basis-55 grow flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span title={bot.name} className="min-w-0 max-w-full truncate text-[15px] font-medium text-foreground">
                {bot.name}
              </span>
              <PresenceStatus online={online === true} known={statusKnown} label={statusLabel ?? (!statusKnown ? "Status unknown" : online ? "Online" : "Offline")} />
              {statusAction ? (
                <span data-bot-card-stop="" className="inline-flex shrink-0 cursor-default">
                  {statusAction}
                </span>
              ) : null}
            </div>
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
              <span className="flex min-w-0 max-w-full items-center gap-1.5">
                <ProviderLogo provider={bot.runtime} className="size-3.5 shrink-0" />
                <span className="truncate" title={runtimeLabel(bot.runtime)}>{runtimeLabel(bot.runtime)}</span>
              </span>
              <span aria-hidden className="shrink-0">·</span>
              {modelLabel ? (
                <span data-testid={tid.botCardModel} title={modelName ?? undefined} className="min-w-0 max-w-full truncate font-mono">
                  {modelLabel}
                </span>
              ) : (
                <span
                  data-testid={tid.botCardModel}
                  className="font-mono text-muted-foreground/70"
                  title="No model set — uses the machine's local default"
                >
                  local default
                </span>
              )}
              {bot.lastRefreshContextAt && (
                <>
                  <span aria-hidden className="shrink-0">·</span>
                  <span className="shrink-0">
                    {formatAwakeDuration(bot.lastRefreshContextAt)}
                  </span>
                </>
              )}
            </span>
          </div>
          {bot.usage?.capability === "supported" && (
            <div data-bot-card-stop="" className="self-center cursor-default">
              <BotTokenUsageHeatmap
                botId={bot.id}
                botName={bot.name}
                usage={bot.usage}
                windowDays={usageWindowDays}
                className="self-center"
              />
            </div>
          )}
        </div>
        {actions ? (
          <div data-bot-card-stop="" className="shrink-0 cursor-default">
            {actions}
          </div>
        ) : null}
      </div>
    </Card>
  )
}
