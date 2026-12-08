"use client"

import { useState, type KeyboardEvent, type SubmitEvent } from "react"
import { ComposerSendButton } from "../../messages/composer/composer-send-button"
import { ApiError, isAbortError } from "@/lib/errors"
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
  placeholder,
  inputLabel,
  inputTestId,
  sendTestId,
  disabled = false,
  className,
  onSend,
}: {
  placeholder: string
  inputLabel: string
  inputTestId: string
  sendTestId: string
  disabled?: boolean
  className?: string
  onSend: (content: string, nonce: string) => Promise<InboxInlineReplyOutcome>
}) {
  const [value, setValue] = useState("")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const trimmed = value.trim()
  const canSend = !disabled && trimmed.length > 0

  const submit = () => {
    if (!canSend) return
    const payload = trimmed
    const nonce = generateReplyNonce()
    setValue("")
    setErrorMessage(null)
    void Promise.resolve(onSend(payload, nonce)).then((outcome) => {
      if (outcome && outcome.accepted === false) {
        setValue((current) => (current.length === 0 ? payload : current))
        setErrorMessage(outcome.error ?? "Could not send reply — try again.")
      }
    }).catch((error) => {
      if (isAbortError(error)) return
      setValue((current) => (current.length === 0 ? payload : current))
      setErrorMessage(formatInlineReplyError(error))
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
      data-message-controls=""
      data-swipe-ignore=""
      className={cn("flex min-w-0 flex-col gap-1.5", className)}
    >
      <div
        data-slot="inbox-reply-composer"
        className={cn(
          "relative rounded-full bg-background/80 ring-1 transition-[background-color,box-shadow] duration-150 motion-reduce:transition-none dark:bg-background/60",
          errorMessage
            ? "ring-destructive/60 focus-within:bg-background focus-within:ring-2 focus-within:ring-destructive/50"
            : "ring-border/50 focus-within:bg-background focus-within:ring-2 focus-within:ring-ring/55 dark:focus-within:bg-background/90",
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
              setValue(event.target.value)
              if (errorMessage) setErrorMessage(null)
            }}
            onKeyDown={handleKeyDown}
            className="block h-6 w-full truncate bg-transparent text-base leading-6 text-foreground placeholder:text-muted-foreground outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:text-sm sm:leading-6"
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
