"use client"

import { useId, useMemo } from "react"
import { PII_TEXT_MAX_BYTES, utf8ByteLength } from "@alook/shared"
import { CircleCheck, Loader2, Play, ShieldAlert } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import styles from "./bot-pii-playground.module.css"

const SAMPLE_PII_EMAIL = ["alex", "example.com"].join("@")
const SAMPLE_PII_MESSAGE =
  `Contact Alex at ${SAMPLE_PII_EMAIL} or 555-019-2834. Demo token: DEMO_API_TOKEN_PLACEHOLDER_0000.`
const TOKEN_RE = /\[REDACTED(?:_[A-Z0-9]+)*\]|[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/gu
const TRAILING_PUNCT_RE = /^[.,;:!?)]/
const MAX_LCS_CELLS = 65_536

type HighlightSegment = { text: string; flagged: boolean }

function pushSegment(segments: HighlightSegment[], text: string, flagged: boolean) {
  if (!text) return
  const prev = segments[segments.length - 1]
  if (prev && prev.flagged === flagged) prev.text += text
  else segments.push({ text, flagged })
}

function extractBlockedSpans(original: string, filtered: string): HighlightSegment[] {
  if (!original || original === filtered) return []
  const orig = original.match(TOKEN_RE) ?? [original]
  const filt = filtered.match(TOKEN_RE) ?? []
  let prefix = 0
  while (prefix < orig.length && prefix < filt.length && orig[prefix] === filt[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < orig.length - prefix && suffix < filt.length - prefix
    && orig[orig.length - 1 - suffix] === filt[filt.length - 1 - suffix]
  ) suffix += 1

  const a = orig.slice(prefix, orig.length - suffix)
  const b = filt.slice(prefix, filt.length - suffix)
  const segments: HighlightSegment[] = []
  if (prefix > 0) pushSegment(segments, orig.slice(0, prefix).join(""), false)

  if (a.length > 0) {
    if (b.length === 0 || a.length * b.length > MAX_LCS_CELLS) {
      pushSegment(segments, a.join(""), true)
    } else {
      const n = a.length, m = b.length, cols = m + 1
      const dp = new Uint16Array((n + 1) * cols)
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          dp[i * cols + j] = a[i] === b[j]
            ? dp[(i + 1) * cols + j + 1]! + 1
            : Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + j + 1]!)
        }
      }
      let i = 0, j = 0
      while (i < n && j < m) {
        if (dp[(i + 1) * cols + j] === dp[i * cols + j]) pushSegment(segments, a[i++]!, true)
        else if (a[i] === b[j] && dp[i * cols + j] === dp[(i + 1) * cols + j + 1]! + 1) {
          pushSegment(segments, a[i++]!, false)
          j += 1
        } else j += 1
      }
      while (i < n) pushSegment(segments, a[i++]!, true)
    }
  }

  if (suffix > 0) pushSegment(segments, orig.slice(orig.length - suffix).join(""), false)
  return segments.some(segment => segment.flagged) ? segments : []
}

function BlockedPreview({ spans }: { spans: readonly HighlightSegment[] }) {
  return (
    <ScrollArea viewportClassName="max-h-40">
      <p data-testid="pii-blocked-preview" className="whitespace-pre-wrap wrap-anywhere text-sm leading-7 text-foreground/90">
        {spans.map((segment, index) => {
          const next = spans[index + 1]
          const glue = segment.flagged && next && !next.flagged ? TRAILING_PUNCT_RE.exec(next.text)?.[0] : undefined
          if (segment.flagged) {
            const mark = <mark key={index} data-flagged="" className={styles.flaggedSpan}>{segment.text}</mark>
            return glue ? <span key={index} className="whitespace-nowrap">{mark}{glue}</span> : mark
          }
          const trimmed = spans[index - 1]?.flagged && TRAILING_PUNCT_RE.test(segment.text) ? segment.text.slice(1) : segment.text
          return trimmed ? <span key={index}>{trimmed}</span> : null
        })}
      </p>
    </ScrollArea>
  )
}

export function BotPiiPlayground({
  value,
  onValueChange,
  result,
  triggeredFilters,
  enabledFilterCount,
  pending,
  error,
  disabled,
  onRun,
}: {
  value: string
  onValueChange: (value: string) => void
  result?: string
  triggeredFilters?: { id: string; name: string }[]
  enabledFilterCount?: number
  pending: boolean
  error?: string
  disabled?: boolean
  onRun: () => void
}) {
  const fieldId = useId()
  const inputId = `${fieldId}-input`
  const noticeId = `${fieldId}-notice`
  const tooLong = utf8ByteLength(value) > PII_TEXT_MAX_BYTES
  const hasResult = result !== undefined
  const isBlocked = hasResult && (triggeredFilters !== undefined ? triggeredFilters.length > 0 : result !== value)
  const phase = pending ? "running" : error ? "error" : hasResult ? (isBlocked ? "blocked" : "allowed") : "idle"
  const blockedSpans = useMemo(
    () => (phase === "blocked" && result !== undefined ? extractBlockedSpans(value, result) : []),
    [phase, value, result],
  )

  return (
    <div className="flex min-w-0 flex-col gap-2" data-slot="pii-playground">
      <div className={`${styles.surface} overflow-hidden rounded-xl`} data-phase={phase}>
        <form
          className="flex flex-col gap-3 p-4"
          onSubmit={event => { event.preventDefault(); if (!pending && !disabled && !tooLong && value.trim()) onRun() }}
        >
          <label htmlFor={inputId} className="sr-only">Message to test</label>
          <Textarea
            aria-describedby={noticeId}
            id={inputId}
            data-testid="pii-playground-input"
            value={value}
            onChange={event => onValueChange(event.target.value)}
            placeholder="Type or paste a message to test your filters…"
            className="max-h-48 min-h-14 resize-none overflow-y-auto scrollbar-none rounded-sm border-0 bg-transparent p-0 text-base leading-relaxed shadow-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 dark:bg-transparent sm:text-sm"
            disabled={pending}
          />
          {tooLong ? <p role="alert" className="text-xs text-destructive">Message is too long — shorten it and try again.</p> : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              data-testid="pii-playground-sample"
              className="-ml-2 min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground sm:h-8 sm:min-h-8"
              onClick={() => onValueChange(SAMPLE_PII_MESSAGE)}
            >
              Try sample
            </Button>
            <Button
              type="submit"
              disabled={pending || disabled || tooLong || !value.trim()}
              variant="outline"
              size="sm"
              className="min-h-11 gap-1.5 px-3.5 sm:h-8 sm:min-h-8"
              data-testid="pii-playground-run"
            >
              <Play aria-hidden="true" className="size-3.5" />
              {pending ? "Checking…" : "Run test"}
            </Button>
          </div>
        </form>

        <div
          className={cn(
            "border-t border-border/70 px-4 py-3",
            phase === "blocked" && styles.verdictBlocked,
            phase === "allowed" && styles.verdictAllowed,
          )}
          aria-live="polite"
          aria-busy={pending}
        >
          {pending ? (
            <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
              <span>Checking on your computer…</span>
            </div>
          ) : error ? (
            <p role="alert" className="flex items-start gap-2 text-xs leading-relaxed text-destructive">
              <ShieldAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </p>
          ) : phase === "blocked" ? (
            <output data-testid="pii-verdict" data-verdict="blocked" className={`${styles.verdict} flex flex-col gap-3`}>
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
                <ShieldAlert aria-hidden="true" className="size-4 shrink-0 text-destructive" />
                <span className="font-medium text-destructive">Blocked locally</span>
                <span className="text-muted-foreground">· won’t send</span>
              </div>
              {blockedSpans.length > 0 ? <BlockedPreview spans={blockedSpans} /> : null}
              {triggeredFilters && triggeredFilters.length > 0 ? (
                <div data-testid="pii-triggered-filters" className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">Matched</span>
                  {triggeredFilters.map(filter => (
                    <span
                      key={filter.id}
                      className="inline-flex max-w-full items-center truncate rounded-md border border-border/80 bg-background/80 px-2 py-0.5 font-mono text-xs leading-normal text-foreground/85"
                    >
                      {filter.name}
                    </span>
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
              {enabledFilterCount === 0
                ? "Turn on a filter to start blocking sensitive info."
                : "Run a test to see if your filters block this draft."}
            </p>
          )}
        </div>
      </div>
      <p id={noticeId} className="text-xs leading-relaxed text-muted-foreground">
        Checked on your computer — never saved.
      </p>
    </div>
  )
}
