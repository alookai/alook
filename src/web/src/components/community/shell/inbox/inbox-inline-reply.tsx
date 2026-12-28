"use client"

import { useState, type KeyboardEvent, type SubmitEvent } from "react"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import {
  clearInboxInlineReplyDraft,
  readInboxInlineReplyDraft,
  writeInboxInlineReplyDraft,
} from "@/lib/community/inbox/inbox-todo-drafts"
import { ComposerSendButton } from "../../messages/composer/composer-send-button"
import { ApiError, isAbortError } from "@/lib/errors"
import { runWithAutoReloadBlocker } from "@/lib/service-worker/auto-reload-guard"
import { cn } from "@/lib/utils"

export function generateReplyNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `ir-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function formatInlineReplyError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return "You're sending messages too quickly — wait a moment and try again."
    if (error.message.trim()) return error.message
  }
  if (error instanceof Error && error.message.trim()) return error.message
  return "Could not send reply — try again."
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
  const [value, setValue] = useState(() => (draftKey ? readInboxInlineReplyDraft(draftKey) : ""))
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const updateValue = (next: string | ((current: string) => string)) => {
    setValue((current) => {
      const resolved = typeof next === "function" ? next(current) : next
      if (draftKey) writeInboxInlineReplyDraft(draftKey, resolved)
      return resolved
    })
  }

  const trimmed = value.trim()
  const hasDraft = trimmed.length > 0
  const canSend = !disabled && hasDraft
  useAutoReloadBlocker(() => hasDraft, hasDraft)

  const submit = () => {
    if (!canSend) return
    const payload = trimmed
    const nonce = generateReplyNonce()
    setValue("")
    if (draftKey) clearInboxInlineReplyDraft(draftKey)
    setErrorMessage(null)
    void runWithAutoReloadBlocker(async () => {
      try {
        const outcome = await onSend(payload, nonce)
        if (outcome && outcome.accepted === false) {
          updateValue((current) => (current.length === 0 ? payload : current))
          setErrorMessage(outcome.error ?? "Could not send reply — try again.")
        }
      } catch (error) {
        if (isAbortError(error)) return
        updateValue((current) => (current.length === 0 ? payload : current))
        setErrorMessage(formatInlineReplyError(error))
      }
    })
  }

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    submit()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) {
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
          ariaLabel="Send reply"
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
