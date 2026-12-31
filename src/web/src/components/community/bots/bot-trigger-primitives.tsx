"use client"

import { community_bots_trigger_connect_in } from "#paraglide/messages/community_bots_trigger_connect_in"
import { ChevronDown } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"

export const TRIGGER_CONTROL_CLASS = "h-11 sm:h-8"
export const TRIGGER_COMPACT_CONTROL_CLASS = "h-10 sm:h-8"

export function DisclosureToggle({
  open,
  onToggle,
  label,
  testId,
  compact = false,
}: {
  open: boolean
  onToggle: () => void
  label: string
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
        "-ml-2 h-auto w-fit max-w-full items-start justify-start gap-1.5 px-2 py-1.5 text-left "
          + "text-xs leading-snug whitespace-normal text-muted-foreground hover:text-foreground",
        compact ? "min-h-9 sm:min-h-7" : "min-h-11 sm:min-h-7",
      )}
    >
      <ChevronDown
        aria-hidden
        className={cn(
          "mt-0.5 size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
          open ? "rotate-0" : "-rotate-90",
        )}
      />
      {label}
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
