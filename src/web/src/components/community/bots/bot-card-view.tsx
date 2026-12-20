import type { MouseEvent, ReactNode } from "react"
import { currentModelObservation, formatModelLabel } from "@alook/shared"
import { AgentAvatar } from "@/components/avatar"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Card } from "@/components/ui/card"
import { cn } from "@/lib/utils"
import { formatAwakeDuration } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import type { BotSummary } from "@/lib/community/bots/bots"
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

export function BotCardView({ bot, online, statusKnown, statusLabel, statusAction, actions, onClick }: {
  bot: BotCardData
  online: boolean
  statusKnown: boolean
  statusLabel?: string
  statusAction?: ReactNode
  actions?: ReactNode
  onClick?: () => void
}) {
  const observed = bot.machineId && bot.runtimeConfigRevision !== undefined
    ? currentModelObservation({ ...bot, machineId: bot.machineId, runtimeConfigRevision: bot.runtimeConfigRevision }, bot.modelObservation)
    : undefined
  const selected = formatModelLabel(bot.runtime, bot.modelName)
  const actual = formatModelLabel(bot.runtime, observed?.model ?? null)
  const pending = !actual && (bot.modelPending || bot.modelObservation !== undefined)
  const different = actual && selected && actual !== selected
  const label = actual ?? selected ?? "Default"
  const title = different ? `Actual: ${observed?.model} · Selected: ${bot.modelName}`
    : (observed?.model ?? bot.modelName ?? `Default — ${runtimeLabel(bot.runtime)} chooses the model`) + (pending ? " · Pending" : "")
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
        "@container flex flex-col gap-3 p-4",
        onClick && "cursor-pointer transition-colors hover:bg-accent/40 hover:ring-foreground/20 has-[[data-slot=bot-card-primary-action]:focus-visible]:ring-2 has-[[data-slot=bot-card-primary-action]:focus-visible]:ring-ring",
      )}
    >
      <div className={cn("flex items-start justify-between gap-3", different && "@max-md:grid @max-md:grid-cols-[auto_minmax(0,1fr)_auto] @max-md:gap-y-2")}>
        <AgentAvatar name={bot.name} avatarUrl={bot.image} seed={bot.id} size={40} />
        <div className={cn("flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-2.5", different && "@max-md:contents")}>
          <div className={cn("flex min-w-0 basis-55 grow flex-col gap-1", different && "@max-md:contents")}>
            <div className={cn("flex min-w-0 flex-wrap items-center gap-2", different && "@max-md:self-center")}>
              {onClick ? (
                <button
                  type="button"
                  data-slot="bot-card-primary-action"
                  title={bot.name}
                  aria-label={`Chat with ${bot.name}`}
                  onClick={handlePrimaryButtonClick}
                  className="min-w-0 max-w-full cursor-pointer truncate rounded-sm text-left text-base font-medium text-foreground focus-visible:outline-none"
                >
                  {bot.name}
                </button>
              ) : (
                <span title={bot.name} className="min-w-0 max-w-full truncate text-base font-medium text-foreground">
                  {bot.name}
                </span>
              )}
              <PresenceStatus online={online === true} known={statusKnown} label={statusLabel ?? (!statusKnown ? "Status unknown" : online ? "Online" : "Offline")} />
              {statusAction ? (
                <span data-bot-card-stop="" className="inline-flex shrink-0 cursor-default">
                  {statusAction}
                </span>
              ) : null}
            </div>
            <span className={cn(
              "flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground",
              (different || bot.lastRefreshContextAt) && "@max-md:gap-1",
              different && "@max-md:col-span-full @max-md:row-start-2",
            )}>
              <span className="flex max-w-max min-w-3.5 flex-1 items-center gap-1.5" title={runtimeLabel(bot.runtime)}>
                <ProviderLogo provider={bot.runtime} className="size-3.5 shrink-0" />
                <span className={cn("truncate", (different || (pending && bot.lastRefreshContextAt)) && "@max-md:sr-only")}>{runtimeLabel(bot.runtime)}</span>
              </span>
              <span aria-hidden className={cn("shrink-0", different && "@max-md:hidden")}>·</span>
              <span data-testid={tid.botCardModel} title={title} className="flex min-w-0 items-center font-mono">
                {different && <span className="shrink-0 whitespace-pre font-sans">{"Using "}</span>}
                <span className="min-w-0 truncate">{label}</span>
                {pending && <span className="shrink-0 whitespace-pre font-sans">{" · Pending"}</span>}
                {different && (
                  <>
                    <span className="shrink-0 whitespace-pre font-sans">{" · Selected "}</span>
                    <span className="min-w-0 truncate">{selected}</span>
                  </>
                )}
              </span>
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
