"use client"

import { useState, type KeyboardEvent, type SubmitEvent } from "react"
import * as m from "#paraglide/messages"
import { isImeConfirming } from "@/lib/ime"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { useInboxInlineReplyDraftState } from "@/lib/community/inbox/inbox-todo-drafts"
import { ComposerSendButton } from "../../messages/composer/composer-send-button"
import { ApiError, getErrorMessage, isAbortError, type FeatureErrorMap } from "@/lib/errors"
import { runWithAutoReloadBlocker } from "@/lib/service-worker/auto-reload-guard"
import { cn } from "@/lib/utils"

export function generateReplyNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `ir-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

const INLINE_REPLY_ERROR_MAP: FeatureErrorMap = {
  rate_limited: () => m.community_shell_inbox_reply_rate_limited(),
  user_blocked: () => m.community_messages_toast_cannot_send_user(),
}

export function formatInlineReplyError(error: unknown): string {
  if (error instanceof ApiError && error.status === 429) {
    return m.community_shell_inbox_reply_rate_limited()
  }
  return getErrorMessage(error, m.community_shell_inbox_reply_send_failed(), INLINE_REPLY_ERROR_MAP)
}

export type InboxInlineReplyOutcome = void | { accepted?: boolean; error?: string }

export function InboxInlineReply({
  draftKey,
  placeholder,
  inputLabel,
  inputTestId,
  sendTestId,
  disabled = false,
  className,
  onSend,
}: {
  draftKey?: string
  placeholder: string
  inputLabel: string
  inputTestId: string
  sendTestId: string
  disabled?: boolean
  className?: string
  onSend: (content: string, nonce: string) => Promise<InboxInlineReplyOutcome>
}) {
  const { value, updateValue, clearForSubmit, restoreOnFailure, isMounted } =
    useInboxInlineReplyDraftState(draftKey)
  const [trackedDraftKey, setTrackedDraftKey] = useState(draftKey)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [replyCommitSeq, setReplyCommitSeq] = useState(0)
  if (trackedDraftKey !== draftKey) {
    setTrackedDraftKey(draftKey)
    setErrorMessage(null)
  }

  const trimmed = value.trim()
  const hasDraft = trimmed.length > 0
  const canSend = !disabled && hasDraft
  useAutoReloadBlocker(() => hasDraft, hasDraft)
  useFinishAnalyticsTimerOnPaint("inbox.reply_optimistic", replyCommitSeq > 0, String(replyCommitSeq))

  const submit = () => {
    if (!canSend) return
    startAnalyticsTimer("inbox.reply_optimistic", "inbox.reply_optimistic", {
      surface: "inbox",
      target: "todo",
    })
    const payload = trimmed
    const nonce = generateReplyNonce()
    const submitEpoch = clearForSubmit()
    setErrorMessage(null)
    setReplyCommitSeq((n) => n + 1)
    void runWithAutoReloadBlocker(async () => {
      try {
        const outcome = await onSend(payload, nonce)
        if (outcome && outcome.accepted === false) {
          restoreOnFailure(payload, submitEpoch)
          if (isMounted()) {
            setErrorMessage(outcome.error ?? m.community_shell_inbox_reply_send_failed())
          }
        }
      } catch (error) {
        if (isAbortError(error)) return
        restoreOnFailure(payload, submitEpoch)
        if (isMounted()) {
          setErrorMessage(formatInlineReplyError(error))
        }
      }
    })
  }

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    submit()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || isImeConfirming(event)) {
      return
    }
    event.preventDefault()
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
      return
    }
    submit()
  }

  return (
    <form
      onSubmit={handleSubmit}
      data-slot="inbox-reply-composer"
      data-message-controls=""
      data-swipe-ignore=""
      className={cn("flex min-w-0 flex-col gap-1.5", className)}
    >
      <div
        data-slot="community-composer-base"
        className={cn(
          "pointer-events-auto relative rounded-(--community-composer-top-radius) bg-muted shadow-(--e1) ring-1 transition-shadow motion-reduce:transition-none",
          errorMessage
            ? "ring-destructive/60 focus-within:ring-2 focus-within:ring-destructive/50"
            : "ring-border/40 focus-within:ring-2 focus-within:ring-ring/60",
        )}
      >
        <div className="py-3 pl-4 pr-16 sm:pr-14">
          <input
            type="text"
            enterKeyHint="send"
            data-testid={inputTestId}
            value={value}
            disabled={disabled}
            placeholder={placeholder}
            aria-label={inputLabel}
            aria-invalid={errorMessage ? true : undefined}
            onChange={(event) => {
              updateValue(event.target.value)
              if (errorMessage) setErrorMessage(null)
            }}
            onKeyDown={handleKeyDown}
            className="alook-touch-input block h-6 w-full truncate bg-transparent text-base leading-6 text-foreground placeholder:text-muted-foreground outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:text-sm sm:leading-6"
          />
        </div>
        <ComposerSendButton
          type="submit"
          testId={sendTestId}
          ariaLabel={m.community_shell_inbox_reply_send_aria()}
          disabled={!canSend}
        />
      </div>
      {errorMessage && (
        <p role="alert" className="wrap-anywhere text-xs font-medium text-destructive">
          {errorMessage}
        </p>
      )}
    </form>
  )
}
