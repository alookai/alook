"use client"

import { botErrorActivityHref, formatBotErrorFixPrompt, type BotErrorEmbed } from "@alook/shared"
import { Check, CircleAlert, Copy } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { IconButton } from "@/components/ui/icon-button"
import { useTransientState } from "@/hooks/use-transient-state"
import { useUiHandlers } from "@/stores/community"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

const COPY_FEEDBACK_MS = 1800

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
  const [copied, setCopied] = useTransientState<boolean>(COPY_FEEDBACK_MS)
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

  const handleCopy = async () => {
    if (readOnly) return
    const prompt = formatBotErrorFixPrompt(card)
    try {
      await navigator.clipboard?.writeText(prompt)
      setCopied(true)
    } catch {
      // Ignore clipboard permission failures.
    }
  }

  return (
    <div
      data-slot="card"
      data-size="sm"
      data-testid={tid.botErrorCard}
      role={readOnly ? "group" : undefined}
      aria-label={readOnly ? card.code : undefined}
      className={cn(
        "group/bot-error-card relative mt-1 flex w-full max-w-98 flex-col gap-2.5 overflow-hidden rounded-xl bg-card px-3.5 py-3 text-left text-sm text-card-foreground ring-1 ring-foreground/10 shadow-xs",
        !readOnly && "transition-all duration-150 ease-out hover:-translate-y-px hover:ring-foreground/20 hover:shadow-md motion-reduce:transition-none motion-reduce:hover:translate-y-0",
        className,
      )}
    >
      {!readOnly && (
        <button
          type="button"
          data-testid={tid.botErrorCardOpen}
          aria-label={`${card.code} — open Bot Activity`}
          onClick={handleOpen}
          className="absolute inset-0 z-0 cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />
      )}

      <div className="pointer-events-none relative z-10 flex w-full flex-col gap-2.5">
        <div className="flex w-full items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className="grid size-6 shrink-0 place-items-center rounded-md bg-destructive/12 text-destructive"
            >
              <CircleAlert className="size-3.5" strokeWidth={2.1} />
            </span>
            <span className="truncate font-mono text-sm font-semibold leading-tight text-destructive">
              {card.code}
            </span>
          </div>

          <div className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
            <time
              dateTime={card.occurredAt}
              title={time.full}
              className="font-mono text-xs tabular-nums"
            >
              {time.short}
            </time>
            {!readOnly && (
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid={tid.botErrorCardCopy}
                data-copied={copied ? "true" : undefined}
                tooltip={copied ? "Copied" : "Copy fix prompt"}
                aria-label="Copy fix prompt"
                onClick={() => void handleCopy()}
                className="pointer-events-auto relative z-20 size-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {copied ? (
                  <Check aria-hidden="true" className="size-3.5 text-primary" />
                ) : (
                  <Copy aria-hidden="true" className="size-3.5" />
                )}
              </IconButton>
            )}
          </div>
        </div>

        {card.message && (
          <div className="line-clamp-3 text-sm leading-normal text-foreground wrap-anywhere">
            {card.message}
          </div>
        )}

        {showMeta && (
          <div className="flex flex-wrap items-center gap-1.5">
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
          </div>
        )}
      </div>
    </div>
  )
}
