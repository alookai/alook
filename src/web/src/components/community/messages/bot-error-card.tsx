"use client"

import { botErrorActivityHref, type BotErrorEmbed } from "@alook/shared"
import { ArrowUpRight, CircleAlert } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { useUiHandlers } from "@/stores/community"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

function formatErrorClock(iso: string): { short: string; full: string } {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) {
    return { short: iso, full: iso }
  }
  const h = String(date.getHours()).padStart(2, "0")
  const m = String(date.getMinutes()).padStart(2, "0")
  const s = String(date.getSeconds()).padStart(2, "0")
  return {
    short: `${h}:${m}:${s}`,
    full: date.toLocaleString(),
  }
}

interface BotErrorCardProps {
  card: BotErrorEmbed
  readOnly?: boolean
  onOpenActivity?: (href: string) => void
  className?: string
}

export function BotErrorCard({
  card,
  readOnly = false,
  onOpenActivity,
  className,
}: BotErrorCardProps) {
  const uiHandlers = useUiHandlers()
  const href = botErrorActivityHref(card.botId)
  const time = formatErrorClock(card.occurredAt)
  const showScope = Boolean(card.scope && card.scope !== card.code)
  const showModel = Boolean(card.model)
  const showMeta = showScope || showModel

  const handleOpen = () => {
    if (readOnly) return
    if (onOpenActivity) {
      onOpenActivity(href)
      return
    }
    uiHandlers.cancelPendingNavigation?.()
    uiHandlers.navigatePath?.(href)
  }

  const surfaceClassName = cn(
    "group/bot-error-card mt-1 flex w-full max-w-98 flex-col gap-2.5 overflow-hidden rounded-xl bg-card px-3.5 py-3 text-left text-sm text-card-foreground ring-1 ring-foreground/10 shadow-xs",
    !readOnly && "cursor-pointer transition-all duration-150 ease-out hover:-translate-y-px hover:ring-foreground/20 hover:shadow-md active:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none motion-reduce:hover:translate-y-0",
    className,
  )

  const content = (
    <>
      <span className="flex w-full items-center justify-between gap-2.5">
        <span className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="grid size-6 shrink-0 place-items-center rounded-md bg-destructive/12 text-destructive"
          >
            <CircleAlert className="size-3.5" strokeWidth={2.1} />
          </span>
          <span className="truncate font-mono text-sm font-semibold leading-tight text-destructive">
            {card.code}
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground">
          <time
            dateTime={card.occurredAt}
            title={time.full}
            className="font-mono text-xs tabular-nums"
          >
            {time.short}
          </time>
          {!readOnly && (
            <ArrowUpRight
              aria-hidden="true"
              className="size-3.5 text-muted-foreground transition-all duration-150 group-hover/bot-error-card:translate-x-px group-hover/bot-error-card:-translate-y-px group-hover/bot-error-card:text-foreground motion-reduce:transition-none"
            />
          )}
        </span>
      </span>

      {card.message && (
        <span className="block line-clamp-3 text-sm leading-normal text-foreground wrap-anywhere">
          {card.message}
        </span>
      )}

      {showMeta && (
        <span className="flex flex-wrap items-center gap-1.5">
          {showScope && (
            <Badge
              variant="secondary"
              className="h-auto max-w-full rounded-md px-1.5 py-0.5 font-mono text-xs font-normal leading-snug text-muted-foreground"
            >
              <span className="truncate">{card.scope}</span>
            </Badge>
          )}
          {showModel && (
            <Badge
              variant="secondary"
              className="h-auto max-w-full rounded-md px-1.5 py-0.5 font-mono text-xs font-normal leading-snug text-muted-foreground"
            >
              <span className="truncate">{card.model}</span>
            </Badge>
          )}
        </span>
      )}
    </>
  )

  if (readOnly) {
    return (
      <div
        role="group"
        data-slot="card"
        data-size="sm"
        data-testid={tid.botErrorCard}
        aria-label={card.code}
        className={surfaceClassName}
      >
        {content}
      </div>
    )
  }

  return (
    <button
      type="button"
      data-slot="card"
      data-size="sm"
      data-testid={tid.botErrorCard}
      aria-label={`${card.code} — open Bot Activity`}
      onClick={handleOpen}
      className={surfaceClassName}
    >
      {content}
    </button>
  )
}
