"use client"

import { botErrorActivityHref, formatBotErrorFixPrompt, type BotErrorEmbed } from "@alook/shared"
import { Check, CircleAlert, Copy } from "@/components/icons/lucide"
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
      data-slot="bot-error-card"
      data-testid={tid.botErrorCard}
      role={readOnly ? "group" : undefined}
      aria-label={readOnly ? card.code : undefined}
      className={cn(
        "group/bot-error-card relative mt-1 flex w-full max-w-80 flex-col gap-1 overflow-hidden rounded-lg border border-border/80 bg-card py-1.5 pr-2.5 pl-3 text-left text-xs text-card-foreground shadow-2xs",
        !readOnly && "transition-colors duration-150 ease-out hover:border-foreground/20 motion-reduce:transition-none",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 w-0.5 bg-destructive/75 transition-colors duration-150 group-hover/bot-error-card:bg-destructive"
      />
      {!readOnly && (
        <button
          type="button"
          data-testid={tid.botErrorCardOpen}
          aria-label={`${card.code} — open Bot Activity`}
          onClick={handleOpen}
          className="absolute inset-0 z-0 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />
      )}

      <div className="pointer-events-none relative z-10 flex w-full flex-col gap-1">
        <div className="flex w-full items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-destructive" strokeWidth={2.1} />
            <span className="truncate font-mono text-xs font-semibold leading-tight text-destructive">
              {card.code}
            </span>
          </div>

          <div className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
            <time
              dateTime={card.occurredAt}
              title={time.full}
              className="font-mono text-xs leading-none tabular-nums opacity-75"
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
                className="pointer-events-auto relative z-20 size-5 rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {copied ? (
                  <Check aria-hidden="true" className="size-3 text-primary" />
                ) : (
                  <Copy aria-hidden="true" className="size-3" />
                )}
              </IconButton>
            )}
          </div>
        </div>

        {card.message && (
          <div className="line-clamp-2 text-xs leading-snug text-foreground/90 wrap-anywhere">
            {card.message}
          </div>
        )}

        {showMeta && (
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-xs leading-tight text-muted-foreground/85">
            {showScope && <span>{card.scope}</span>}
            {showScope && showModel && <span aria-hidden="true" className="opacity-50">·</span>}
            {showModel && <span className="truncate">{card.model}</span>}
          </div>
        )}
      </div>
    </div>
  )
}
