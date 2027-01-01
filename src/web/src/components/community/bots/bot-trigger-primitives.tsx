"use client"

import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_bots_trigger_connect_in } from "#paraglide/messages/community_bots_trigger_connect_in"
import { community_bots_trigger_copy_err_manual } from "#paraglide/messages/community_bots_trigger_copy_err_manual"
import { security_cmd_copy_aria } from "#paraglide/messages/security_cmd_copy_aria"
import { useState } from "react"
import { Check, ChevronDown, Copy } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { copyTextToClipboard } from "@/lib/clipboard"
import { isAbortError } from "@/lib/errors"
import { cn } from "@/lib/utils"

export const TRIGGER_CONTROL_CLASS = "h-11 sm:h-8"
export const TRIGGER_COMPACT_CONTROL_CLASS = "h-10 sm:h-8"

export function useCopyText(sourceKey: string) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle")
  const source = useCommunityViewSource(sourceKey)

  const copy = async (text: string) => {
    const assert = source.capture()
    try {
      assert()
      await copyTextToClipboard(text)
      assert()
      setCopyState("copied")
    } catch (cause) {
      if (!isAbortError(cause)) {
        try {
          assert()
          setCopyState("error")
        } catch {
          return
        }
      }
    }
  }

  return { copyState, setCopyState, copy }
}

export function CopyableWellField({
  id,
  label,
  value,
  testId,
  compact = false,
}: {
  id: string
  label: string
  value: string
  testId: string
  compact?: boolean
}) {
  const { copyState, copy } = useCopyText(`webhook-copy:${id}`)
  const wellControl = compact ? "h-8" : "h-9 sm:h-8"

  return (
    <div
      data-slot="invite-link-well"
      className={compact ? "space-y-1 rounded-lg p-2" : "space-y-1.5 rounded-xl p-2.5"}
    >
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      <div className={compact ? "flex items-center gap-1.5" : "flex items-center gap-2"}>
        <Input
          id={id}
          data-testid={testId}
          data-alook-touch-audit-ignore=""
          className={`${wellControl} min-w-0 flex-1 font-mono text-xs`}
          readOnly
          value={value}
          autoComplete="off"
          spellCheck={false}
          onFocus={(event) => event.target.select()}
        />
        <Button
          type="button"
          variant="ghost"
          size={compact ? "sm" : undefined}
          className={cn(wellControl, "shrink-0 gap-1.5", compact ? "px-2" : "px-2.5")}
          aria-label={security_cmd_copy_aria({ command: label })}
          onClick={() => {
            void copy(value)
          }}
        >
          {copyState === "copied" ? (
            <Check className={compact ? "size-3.5" : "size-4"} aria-hidden />
          ) : (
            <Copy className={compact ? "size-3.5" : "size-4"} aria-hidden />
          )}
          <span>{copyState === "copied" ? common_state_copied() : common_action_copy()}</span>
        </Button>
      </div>
      {copyState === "error" ? (
        <p role="status" className="text-xs text-muted-foreground">
          {community_bots_trigger_copy_err_manual()}
        </p>
      ) : null}
    </div>
  )
}

export function DisclosureToggle({
  open,
  onToggle,
  label,
  summary,
  testId,
  compact = false,
}: {
  open: boolean
  onToggle: () => void
  label: string
  summary?: string
  testId?: string
  compact?: boolean
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-testid={testId}
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        "-ml-2 h-auto w-fit max-w-full items-start justify-start gap-1.5 px-2 text-left "
          + "text-xs leading-snug whitespace-normal text-muted-foreground hover:text-foreground",
        compact ? "min-h-11 py-2 sm:min-h-7 sm:py-1" : "min-h-11 py-2.5 sm:min-h-8 sm:py-1.5",
      )}
    >
      <ChevronDown
        aria-hidden
        className={cn(
          "mt-0.5 size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
          open ? "rotate-0" : "-rotate-90",
        )}
      />
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className={summary ? "font-medium text-foreground" : undefined}>{label}</span>
        {summary ? <span className="text-muted-foreground">{summary}</span> : null}
      </span>
    </Button>
  )
}

export function MonoInputField({
  id,
  label,
  testId,
  value,
  onChange,
  placeholder,
  disabled,
  required,
  maxLength,
  type = "password",
  autoComplete = "new-password",
  compact = false,
}: {
  id: string
  label: string
  testId: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  disabled: boolean
  required?: boolean
  maxLength?: number
  type?: "password" | "text"
  autoComplete?: string
  compact?: boolean
}) {
  const control = compact ? TRIGGER_COMPACT_CONTROL_CLASS : TRIGGER_CONTROL_CLASS
  return (
    <div className={compact ? "space-y-1.5" : "space-y-2"}>
      <Label htmlFor={id} className={compact ? "text-xs font-medium text-foreground" : undefined}>
        {label}
      </Label>
      <Input
        id={id}
        data-testid={testId}
        type={type === "password" ? "password" : undefined}
        className={`${control} font-mono text-xs`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        maxLength={maxLength}
        placeholder={placeholder}
        autoComplete={autoComplete}
        required={required}
        disabled={disabled}
      />
    </div>
  )
}

export function SetupStepsList({
  label,
  steps,
  boxed = false,
}: {
  label: string
  steps: readonly string[]
  boxed?: boolean
}) {
  return (
    <div className={boxed ? "space-y-1.5 rounded-lg bg-muted/40 p-2.5" : "space-y-2"}>
      <p className="text-xs font-medium text-foreground">
        {community_bots_trigger_connect_in({ provider: label })}
      </p>
      <ol className="list-decimal space-y-1 pl-4 text-xs leading-5 text-muted-foreground">
        {steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
    </div>
  )
}
