"use client"

import { useId } from "react"
import {
  community_bots_pii_playground_allowed_desc,
} from "#paraglide/messages/community_bots_pii_playground_allowed_desc"
import { community_bots_trigger_sender_allowed } from "#paraglide/messages/community_bots_trigger_sender_allowed"
import {
  community_bots_pii_playground_blocked_desc,
} from "#paraglide/messages/community_bots_pii_playground_blocked_desc"
import { community_bots_tasks_blocked } from "#paraglide/messages/community_bots_tasks_blocked"
import { community_bots_pii_playground_checking } from "#paraglide/messages/community_bots_pii_playground_checking"
import {
  community_bots_pii_playground_error_title,
} from "#paraglide/messages/community_bots_pii_playground_error_title"
import {
  community_bots_pii_playground_idle_no_filters,
} from "#paraglide/messages/community_bots_pii_playground_idle_no_filters"
import {
  community_bots_pii_playground_idle_ready,
} from "#paraglide/messages/community_bots_pii_playground_idle_ready"
import {
  community_bots_pii_playground_input_label,
} from "#paraglide/messages/community_bots_pii_playground_input_label"
import { community_bots_pii_playground_matched } from "#paraglide/messages/community_bots_pii_playground_matched"
import { community_bots_pii_playground_notice } from "#paraglide/messages/community_bots_pii_playground_notice"
import {
  community_bots_pii_playground_placeholder,
} from "#paraglide/messages/community_bots_pii_playground_placeholder"
import { community_bots_pii_playground_run } from "#paraglide/messages/community_bots_pii_playground_run"
import { community_bots_pii_playground_sample } from "#paraglide/messages/community_bots_pii_playground_sample"
import {
  community_bots_pii_playground_sample_message,
} from "#paraglide/messages/community_bots_pii_playground_sample_message"
import { community_bots_pii_playground_too_long } from "#paraglide/messages/community_bots_pii_playground_too_long"
import {
  community_settings_computer_use_checking,
} from "#paraglide/messages/community_settings_computer_use_checking"
import { PII_TEXT_MAX_BYTES, utf8ByteLength } from "@alook/shared"
import { Loader2, Play, ShieldAlert } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { RubberStamp } from "@/components/ui/rubber-stamp"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import styles from "./bot-pii-playground.module.css"

const SAMPLE_PII_EMAIL = ["alex", "example.com"].join("@")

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
        <form className="flex flex-col gap-2.5 px-4 pt-3.5 pb-3" onSubmit={event => { event.preventDefault(); if (!pending && !disabled && !tooLong && value.trim()) onRun() }}>
          <label htmlFor={inputId} className="sr-only">
            {community_bots_pii_playground_input_label()}
          </label>
          <Textarea
            aria-describedby={noticeId} id={inputId} data-testid="pii-playground-input"
            value={value} onChange={event => onValueChange(event.target.value)} disabled={pending}
            placeholder={community_bots_pii_playground_placeholder()}
            className="max-h-48 min-h-13 resize-none overflow-y-auto scrollbar-none rounded-sm border-0 bg-transparent p-0 text-base leading-relaxed text-foreground/85 shadow-none placeholder:text-muted-foreground/65 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 dark:bg-transparent sm:text-sm"
          />
          {tooLong ? (
            <p role="alert" className="text-xs text-destructive">
              {community_bots_pii_playground_too_long()}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              data-testid="pii-playground-sample"
              className="-ml-2 min-h-11 px-2 text-xs text-muted-foreground/85 hover:text-foreground sm:h-8 sm:min-h-8"
              onClick={() => onValueChange(
                community_bots_pii_playground_sample_message({ email: SAMPLE_PII_EMAIL }),
              )}
            >
              {community_bots_pii_playground_sample()}
            </Button>
            <Button
              type="submit"
              variant="outline"
              size="sm"
              data-testid="pii-playground-run"
              disabled={pending || disabled || tooLong || !value.trim()}
              className="min-h-11 gap-1.5 px-3.5 sm:h-8 sm:min-h-8"
            >
              <Play aria-hidden="true" className="size-3.5" />
              <span>{pending ? community_settings_computer_use_checking() : community_bots_pii_playground_run()}</span>
            </Button>
          </div>
        </form>
        <div
          className={cn(
            "bg-muted/25 px-4",
            phase === "idle" ? "py-2.5" : phase === "running" ? "py-3" : "py-4",
            (phase === "blocked" || phase === "error") && styles.verdictBlocked,
            phase === "allowed" && styles.verdictAllowed,
          )}
          aria-live="polite"
          aria-busy={pending}
        >
          {pending ? (
            <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2
                aria-hidden="true"
                className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
              />
              <span>{community_bots_pii_playground_checking()}</span>
            </div>
          ) : error ? (
            <div role="alert" className={`${styles.verdict} flex items-start gap-2.5`}>
              <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-semibold leading-snug text-destructive">
                  {community_bots_pii_playground_error_title()}
                </p>
                <p className="text-xs leading-relaxed text-foreground/75">{error}</p>
              </div>
            </div>
          ) : phase === "blocked" ? (
            <output data-testid="pii-verdict" data-verdict="blocked" className={`${styles.verdict} flex flex-col gap-3.5`}>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-1">
                <RubberStamp
                  label={community_bots_tasks_blocked()}
                  tone="destructive"
                />
                <p className="min-w-0 text-sm font-medium leading-snug text-foreground/85">
                  {community_bots_pii_playground_blocked_desc()}
                </p>
              </div>
              {triggeredFilters && triggeredFilters.length > 0 ? (
                <div data-testid="pii-triggered-filters" className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    {community_bots_pii_playground_matched()}
                  </span>
                  {triggeredFilters.map(filter => (
                    <span key={filter.id} className="inline-flex max-w-full items-center truncate rounded-md border border-border/80 bg-background/90 px-2 py-0.5 font-mono text-xs leading-normal text-foreground/90 dark:bg-white/6">{filter.name}</span>
                  ))}
                </div>
              ) : null}
            </output>
          ) : phase === "allowed" ? (
            <output data-testid="pii-verdict" data-verdict="allowed" className={`${styles.verdict} flex flex-wrap items-center gap-x-4 gap-y-2 py-1`}>
              <RubberStamp
                label={community_bots_trigger_sender_allowed()}
                tone="pass"
              />
              <p className="min-w-0 text-sm font-medium leading-snug text-foreground/85">
                {community_bots_pii_playground_allowed_desc()}
              </p>
            </output>
          ) : (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {enabledFilterCount === 0
                ? community_bots_pii_playground_idle_no_filters()
                : community_bots_pii_playground_idle_ready()}
            </p>
          )}
        </div>
      </div>
      <p id={noticeId} className="text-xs leading-relaxed text-muted-foreground">
        {community_bots_pii_playground_notice()}
      </p>
    </div>
  )
}
