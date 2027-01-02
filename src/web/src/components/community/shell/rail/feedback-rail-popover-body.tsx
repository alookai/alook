"use client"

import { useCallback, useRef, type CSSProperties, type KeyboardEvent } from "react"
import * as m from "#paraglide/messages"
import type { UserFeedbackReply } from "@alook/shared"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { PopoverContent } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Textarea } from "@/components/ui/textarea"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { formatRelativeTime } from "@/lib/community/format-time"
import {
  FEEDBACK_MATRIX_COLS,
  FEEDBACK_MATRIX_ROWS,
  FEEDBACK_MATRIX_TOTAL_DOTS,
  isFeedbackTooLong,
  resolveFeedbackChargeTier,
  resolveFeedbackLitDots,
  submitUserFeedbackInBackground,
  toastFeedbackError,
  useFeedbackAutoClose,
  useFeedbackAutoFocus,
} from "@/hooks/community/use-zen-feedback"
import { tid } from "@/lib/community/testids"
import { isImeConfirming } from "@/lib/ime"
import { cn } from "@/lib/utils"
import styles from "./feedback-rail-trigger.module.css"

type Spark = readonly [number, number, number, number, number, number, number, string]

const DOT_PITCH = 5.4
const DOT_R = 1.58
const MATRIX_PAD = 3
const MATRIX_W = +(MATRIX_PAD * 2 + (FEEDBACK_MATRIX_COLS - 1) * DOT_PITCH + DOT_R * 2).toFixed(2)
const MATRIX_H = +(MATRIX_PAD * 2 + (FEEDBACK_MATRIX_ROWS - 1) * DOT_PITCH + DOT_R * 2).toFixed(2)
// Organic bottom-left -> top-right diagonal phosphor wave order across all 28 LEDs.
const MATRIX_CELLS = Array.from({ length: FEEDBACK_MATRIX_TOTAL_DOTS }, (_, i) => {
  const col = i % FEEDBACK_MATRIX_COLS
  const row = Math.floor(i / FEEDBACK_MATRIX_COLS)
  return {
    key: `${col}-${row}`,
    cx: +(MATRIX_PAD + DOT_R + col * DOT_PITCH).toFixed(2),
    cy: +(MATRIX_PAD + DOT_R + row * DOT_PITCH).toFixed(2),
    wave: col * 1.18 + (FEEDBACK_MATRIX_ROWS - 1 - row) * 0.92 + row * 0.01,
  }
}).sort((a, b) => a.wave - b.wave).map((cell, order) => ({ ...cell, order }))

const FULL_SPARKS: readonly Spark[] = [
  [12, 3, 1.05, -2.2, -8.5, -0.25, 2.2, "var(--c3)"],
  [24, 2.5, 1.15, 1.6, -9.5, -1.1, 1.95, "var(--c2)"],
  [35, 3.5, 1.0, 2.8, -8, -1.65, 2.35, "var(--p1)"],
]

const SENT_PITCH = 6.2
const SENT_R = 2.1
const SENT_DIM = +(6 * SENT_PITCH + SENT_R * 2).toFixed(2)
const SENT_CELLS = [
  "0000000", "0000010", "0000110", "1001100", "1111000", "0110000", "0000000",
].flatMap((row, r) =>
  [...row].map((ch, c) => ({
    key: `${r}-${c}`,
    cx: +(c * SENT_PITCH + SENT_R).toFixed(2),
    cy: +(r * SENT_PITCH + SENT_R).toFixed(2),
    lit: ch === "1",
  })),
)
const SENT_SPARKS: readonly Spark[] = [
  [6, 7, 1.75, -7.5, -15, -0.15, 2.0, "var(--c2)"],
  [36, 6, 1.9, 7.5, -16.5, -0.55, 1.85, "var(--p1)"],
  [21, 2.5, 1.55, 1.8, -17, -0.95, 2.15, "var(--c3)"],
  [40, 22, 1.5, 8, -13, -1.25, 2.3, "var(--c2)"],
  [3, 23, 1.55, -7.5, -13, -0.75, 2.2, "var(--p1)"],
  [29, 2, 1.35, 4.5, -14.5, -1.5, 2.05, "var(--c3)"],
]

const TIER_ON = ["var(--muted-foreground)", "var(--c1)", "var(--c2)", "var(--c3)"] as const
const TIER_PEAK = ["var(--p1)", "var(--p1)", "var(--p2)", "var(--p3)"] as const
const AURA_BG: Record<string, string | undefined> = {
  "1": "radial-gradient(66% 54% at 14% 102%, var(--a1), transparent 72%)",
  "2": "radial-gradient(72% 58% at 16% 102%, var(--a2), transparent 74%)",
  "3": "radial-gradient(70% 58% at 15% 102%, var(--a3), transparent 72%), "
    + "radial-gradient(54% 46% at 84% 102%, var(--a2), transparent 70%)",
  sent: "radial-gradient(68% 64% at 50% 38%, var(--a3), transparent 72%)",
}

function renderSparks(sparks: readonly Spark[], staticSparks: boolean, slot?: string) {
  return sparks.map(([cx, cy, r, dx, rise, delay, dur, color], idx) => (
    <circle
      key={idx} data-slot={slot} r={r} fill={color}
      cx={staticSparks ? cx + dx * 0.42 : cx}
      cy={staticSparks ? cy + rise * 0.44 : cy}
      opacity={staticSparks ? 0.9 : undefined}
      className={staticSparks ? undefined : styles.spark}
      style={staticSparks ? undefined : ({
        "--dx": `${dx}px`, "--dy": `${rise}px`, "--d": `${delay}s`, "--t": `${dur}s`,
      } as CSSProperties)}
    />
  ))
}

export function FeedbackDotMatrix({ litDots, staticSparks = false }: { litDots: number; staticSparks?: boolean }) {
  const clamped = Math.max(0, Math.min(FEEDBACK_MATRIX_TOTAL_DOTS, litDots))
  const tier = resolveFeedbackChargeTier(clamped)
  const isFull = clamped >= FEEDBACK_MATRIX_TOTAL_DOTS
  const onColor = TIER_ON[tier]
  const peakColor = TIER_PEAK[tier]

  return (
    <div
      data-slot="feedback-dot-matrix" data-lit-dots={String(clamped)} data-tier={String(tier)}
      className="inline-flex items-center select-none"
    >
      <svg
        width={MATRIX_W} height={MATRIX_H} viewBox={`0 0 ${MATRIX_W} ${MATRIX_H}`}
        aria-hidden="true" className="block shrink-0 overflow-visible"
      >
        {MATRIX_CELLS.map((cell) => {
          const isLit = cell.order < clamped
          const isLeading = isLit && cell.order === clamped - 1 && !isFull
          return (
            <g key={cell.key}>
              <circle
                cx={cell.cx} cy={cell.cy} r={isLeading ? DOT_R * 2.1 : DOT_R * 1.65}
                fill={onColor} data-lit={isLit ? "true" : undefined}
                className="transition-opacity duration-200 motion-reduce:transition-none"
                style={{ opacity: isLit ? 0.38 : 0 }}
              />
              <circle
                cx={cell.cx} cy={cell.cy} r={DOT_R}
                fill={isLit ? (isLeading ? peakColor : onColor) : "var(--o)"}
                className={cn(
                  styles.dot,
                  "transition-transform duration-150 motion-reduce:transition-none",
                  isLit && !staticSparks && styles.dotIgnite,
                )}
              />
            </g>
          )
        })}
        {isFull && renderSparks(FULL_SPARKS, staticSparks, "feedback-dot-spark")}
      </svg>
    </div>
  )
}

export type ZenFeedbackBodyProps = {
  draft: string
  sent?: boolean
  autoFocus?: boolean
  staticSparks?: boolean
  latestReply?: UserFeedbackReply | null
  onDismissReply?: () => void
  onDraftChange?: (draft: string) => void
  onSent?: () => void
  onSendError?: (draft: string) => void
  onAutoClose?: () => void
}

export function ZenFeedbackCardBody({
  draft,
  sent = false,
  autoFocus = true,
  staticSparks = false,
  latestReply = null,
  onDismissReply,
  onDraftChange,
  onSent,
  onSendError,
  onAutoClose,
}: ZenFeedbackBodyProps) {
  const composingRef = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const litDots = resolveFeedbackLitDots(draft)
  const tier = resolveFeedbackChargeTier(litDots)
  const auraTier = sent ? "sent" : String(tier)
  const shortcutHint = typeof navigator !== "undefined"
    && !/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
    ? "Ctrl+↵"
    : "⌘↵"

  useFeedbackAutoFocus(textareaRef, autoFocus && !sent)
  useFeedbackAutoClose(sent, onAutoClose)

  const handleSend = useCallback(() => {
    const trimmed = draft.trim()
    if (sent || !trimmed) return
    if (isFeedbackTooLong(trimmed)) {
      toastFeedbackError(m.community_shell_feedback_error_too_long())
      return
    }
    onDraftChange?.("")
    onSent?.()
    submitUserFeedbackInBackground({ text: trimmed, onError: onSendError })
  }, [draft, onDraftChange, onSendError, onSent, sent])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || isImeConfirming(event)) return
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      handleSend()
    }
  }, [handleSend])

  return (
    <>
      <span
        aria-hidden="true" data-tier={auraTier}
        className={cn(styles.aura, "pointer-events-none absolute inset-0 z-0")}
        style={{ opacity: auraTier === "0" ? 0 : 1, background: AURA_BG[auraTier] }}
      />
      {sent ? (
        <div
          data-slot="feedback-sent-confirmation" role="status" aria-live="polite"
          className={cn(styles.sentEnter, "relative z-1 flex flex-col items-center justify-center gap-4 text-center")}
          style={{ minHeight: 214 }}
        >
          <div className="relative grid size-16 place-items-center">
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-full"
              style={{ background: "var(--c3)", opacity: 0.25, filter: "blur(16px)" }}
            />
            <svg
              width={SENT_DIM} height={SENT_DIM} viewBox={`0 0 ${SENT_DIM} ${SENT_DIM}`}
              aria-hidden="true" className="relative block overflow-visible"
            >
              {SENT_CELLS.map((cell) => (
                <g key={cell.key}>
                  {cell.lit && <circle cx={cell.cx} cy={cell.cy} r={SENT_R * 1.7} fill="var(--c3)" opacity={0.25} />}
                  <circle cx={cell.cx} cy={cell.cy} r={SENT_R} fill={cell.lit ? "var(--c3)" : "var(--o)"} />
                  {!cell.lit && !staticSparks && (
                    <circle cx={cell.cx} cy={cell.cy} r={SENT_R} fill="var(--c3)" className={styles.matrixFlash} />
                  )}
                </g>
              ))}
              {renderSparks(SENT_SPARKS, staticSparks)}
            </svg>
          </div>
          <div className="space-y-1">
            <p className="py-0.5 -my-0.5 font-brand text-3xl leading-tight font-medium text-foreground">
              {m.community_shell_feedback_sent_title()}
            </p>
            <p className="text-13 text-muted-foreground">{m.community_shell_feedback_sent_subtitle()}</p>
          </div>
        </div>
      ) : (
        <div
          data-slot="zen-feedback-composer"
          className="relative z-1 flex flex-col justify-between"
          style={latestReply ? undefined : { minHeight: 214 }}
        >
          {latestReply && (
            <div
              data-slot="feedback-team-reply"
              className={cn(styles.replySlip, "mb-4 rounded-2xl px-3.5 py-3")}
            >
              <div className="flex items-center gap-1.5">
                <AlookLogoMark className="size-4 shrink-0" />
                <span className="text-xs font-semibold text-foreground">
                  {m.community_shell_feedback_reply_from()}
                </span>
                <span className="text-2xs tabular-nums text-muted-foreground">
                  {formatRelativeTime(latestReply.repliedAt)}
                </span>
                {onDismissReply && (
                  <Tooltip>
                    <TooltipTrigger
                      render={(
                        <button
                          type="button"
                          data-slot="feedback-reply-dismiss"
                          onClick={onDismissReply}
                          aria-label={m.community_shell_feedback_reply_dismiss()}
                          className={cn(
                            "relative ml-auto -mr-1 grid size-6 shrink-0 place-items-center rounded-full",
                            "before:absolute before:-inset-2.5 before:content-[''] sm:before:hidden",
                            "text-muted-foreground transition-colors duration-150",
                            "hover:bg-foreground/5 hover:text-foreground",
                            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                            "motion-reduce:transition-none",
                          )}
                        >
                          <X className="size-3.5" isAnimated={false} aria-hidden="true" />
                        </button>
                      )}
                    />
                    <TooltipContent side="top">
                      {m.community_shell_feedback_reply_dismiss()}
                    </TooltipContent>
                  </Tooltip>
                )}
              </div>
              <p className="mt-1.5 line-clamp-2 text-xs leading-snug text-muted-foreground">
                {m.community_shell_feedback_reply_quote({ text: latestReply.feedbackText })}
              </p>
              <ScrollArea className="mt-2" viewportClassName="max-h-40">
                <p
                  data-slot="feedback-reply-body"
                  className="whitespace-pre-wrap wrap-break-word text-13 leading-relaxed text-foreground"
                >
                  {latestReply.replyText}
                </p>
              </ScrollArea>
            </div>
          )}
          <h2 className="font-brand text-2xl leading-tight font-medium text-foreground">
            <span>{m.community_shell_feedback_header_lead()}</span>{" "}
            <span className="text-muted-foreground opacity-75">{m.community_shell_feedback_header_to()}</span>
          </h2>
          <Textarea
            ref={textareaRef}
            value={draft}
            aria-label={m.community_shell_feedback_input_aria()}
            placeholder={m.community_shell_feedback_placeholder()}
            rows={latestReply ? 3 : 4}
            onCompositionStart={() => { composingRef.current = true }}
            onCompositionEnd={(e) => {
              composingRef.current = false
              onDraftChange?.(e.currentTarget.value)
            }}
            onChange={(e) => onDraftChange?.(e.currentTarget.value)}
            onKeyDown={handleKeyDown}
            style={latestReply
              ? { minHeight: 84, maxHeight: 180, margin: "10px 0 14px" }
              : { minHeight: 118, maxHeight: 240, margin: "14px 0 20px" }}
            className={cn(
              styles.paperField,
              "w-full resize-none border-0 leading-relaxed text-foreground sm:text-base",
            )}
          />
          <div className="flex items-center justify-between gap-3">
            <FeedbackDotMatrix litDots={litDots} staticSparks={staticSparks} />
            <Button
              type="button"
              size="sm"
              disabled={litDots === 0}
              onClick={handleSend}
              className="h-8 px-3.5 text-13"
              style={tier === 3 ? { filter: "saturate(1.1) brightness(1.04)" } : undefined}
            >
              <span>{m.community_shell_feedback_send()}</span>
              <span aria-hidden="true" translate="no" className="hidden text-2xs font-normal opacity-75 sm:inline">
                {shortcutHint}
              </span>
            </Button>
          </div>
        </div>
      )}
    </>
  )
}

export function FeedbackRailPopover({ isMobile, ...bodyProps }: { isMobile: boolean } & ZenFeedbackBodyProps) {
  return (
    <PopoverContent
      side={isMobile ? "bottom" : "right"} align="start"
      alignOffset={isMobile ? 0 : -14} sideOffset={isMobile ? 12 : 14}
      collisionPadding={12} initialFocus={false}
      data-testid={tid.serverRailFeedbackPopover} data-feedback-popover=""
      className={cn(styles.card, "relative overflow-hidden")}
    >
      <ZenFeedbackCardBody {...bodyProps} />
    </PopoverContent>
  )
}
