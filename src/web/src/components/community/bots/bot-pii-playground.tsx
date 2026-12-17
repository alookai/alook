"use client"

import { useId } from "react"
import { PII_TEXT_MAX_BYTES, utf8ByteLength } from "@alook/shared"
import { CircleCheck, Loader2, Play, ShieldAlert } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import styles from "./bot-pii-playground.module.css"

const SAMPLE_PII_EMAIL = ["alex", "example.com"].join("@")
const SAMPLE_PII_MESSAGE = `Contact Alex at ${SAMPLE_PII_EMAIL} or 415-555-0199. Demo token: DEMO_API_TOKEN_PLACEHOLDER_0000.`

export function BotPiiPlayground({
  value, onValueChange, result, triggeredFilters, enabledFilterCount, pending, error, disabled, onRun,
}: {
  value: string; onValueChange: (value: string) => void; result?: string
  triggeredFilters?: readonly { id: string; name: string }[]; enabledFilterCount?: number
  pending: boolean; error?: string; disabled?: boolean; onRun: () => void
}) {
  const fieldId = useId(), inputId = `${fieldId}-input`, noticeId = `${fieldId}-notice`
  const tooLong = utf8ByteLength(value) > PII_TEXT_MAX_BYTES
  const hasResult = result !== undefined || triggeredFilters !== undefined
  const isBlocked = hasResult && (triggeredFilters !== undefined ? triggeredFilters.length > 0 : result !== value)
  const phase = pending ? "running" : error ? "error" : hasResult ? (isBlocked ? "blocked" : "allowed") : "idle"

  return (
    <div className="flex min-w-0 flex-col gap-2" data-slot="pii-playground">
      <div className={`${styles.surface} overflow-hidden rounded-xl`} data-phase={phase}>
        <form className="flex flex-col gap-3 p-4" onSubmit={event => { event.preventDefault(); if (!pending && !disabled && !tooLong && value.trim()) onRun() }}>
          <label htmlFor={inputId} className="sr-only">Message to test</label>
          <Textarea
            aria-describedby={noticeId} id={inputId} data-testid="pii-playground-input"
            value={value} onChange={event => onValueChange(event.target.value)} disabled={pending}
            placeholder="Type or paste a message to test your filters…"
            className="max-h-48 min-h-14 resize-none overflow-y-auto scrollbar-none rounded-sm border-0 bg-transparent p-0 text-base leading-relaxed shadow-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 dark:bg-transparent sm:text-sm"
          />
          {tooLong ? <p role="alert" className="text-xs text-destructive">Message is too long — shorten it and try again.</p> : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={pending} data-testid="pii-playground-sample" className="-ml-2 min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground sm:h-8 sm:min-h-8" onClick={() => onValueChange(SAMPLE_PII_MESSAGE)}>Try sample</Button>
            <Button type="submit" variant="outline" size="sm" data-testid="pii-playground-run" disabled={pending || disabled || tooLong || !value.trim()} className="min-h-11 gap-1.5 px-3.5 sm:h-8 sm:min-h-8">
              <Play aria-hidden="true" className="size-3.5" />{pending ? "Checking…" : "Run test"}
            </Button>
          </div>
        </form>
        <div className={cn("border-t border-border/70 px-4 py-3", (phase === "blocked" || phase === "error") && styles.verdictBlocked, phase === "allowed" && styles.verdictAllowed)} aria-live="polite" aria-busy={pending}>
          {pending ? (
            <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" /><span>Checking on your computer…</span>
            </div>
          ) : error ? (
            <p role="alert" className={`${styles.verdict} flex items-start gap-2 text-xs leading-relaxed text-destructive`}>
              <ShieldAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" /><span>{error}</span>
            </p>
          ) : phase === "blocked" ? (
            <output data-testid="pii-verdict" data-verdict="blocked" className={`${styles.verdict} flex flex-col gap-2.5`}>
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
                <ShieldAlert aria-hidden="true" className="size-4 shrink-0 text-destructive" />
                <span className="font-medium text-destructive">Blocked locally</span>
                <span className="text-muted-foreground">· won’t send</span>
              </div>
              {triggeredFilters && triggeredFilters.length > 0 ? (
                <div data-testid="pii-triggered-filters" className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">Matched</span>
                  {triggeredFilters.map(filter => (
                    <span key={filter.id} className="inline-flex max-w-full items-center truncate rounded-md border border-border/80 bg-background/80 px-2 py-0.5 font-mono text-xs leading-normal text-foreground/85">{filter.name}</span>
                  ))}
                </div>
              ) : null}
            </output>
          ) : phase === "allowed" ? (
            <output data-testid="pii-verdict" data-verdict="allowed" className={`${styles.verdict} flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm`}>
              <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-approval-pass" />
              <span className="font-medium text-approval-pass">Allowed</span>
              <span className="text-muted-foreground">· no filters matched</span>
            </output>
          ) : (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {enabledFilterCount === 0 ? "Turn on a filter to start blocking sensitive info." : "Run a test to see if your filters block this draft."}
            </p>
          )}
        </div>
      </div>
      <p id={noticeId} className="text-xs leading-relaxed text-muted-foreground">Checked on your computer — never saved.</p>
    </div>
  )
}
