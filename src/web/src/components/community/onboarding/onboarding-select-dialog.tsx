"use client"

import { useId, useState, type ReactNode, type SubmitEvent } from "react"
import { type LucideIcon } from "lucide-react";
import { CheckIcon, ChevronDown, LoaderCircleIcon, PencilIcon, RefreshCwIcon } from "@/components/icons/lucide";

import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { ProviderLogo } from "@/components/brand/provider-logo"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  OnboardingProgress,
} from "./onboarding-surface"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { cn } from "@/lib/utils"
import {
  changeOnboardingCustomValue,
  selectOnboardingOption,
} from "./onboarding-selection-state"

export type OnboardingSelectOption = {
  value: string
  label: string
  description?: string
  disabled?: boolean
  icon?: LucideIcon
  provider?: string
  accentKey?: string
  advanced?: boolean
}

type OnboardingSelectDialogStatus =
  | "idle"
  | "loading"
  | "error"
  | "success"

export type OnboardingSelectDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  step?: { current: number; total: number }
  title: string
  description?: string
  options: OnboardingSelectOption[]
  value: string
  onValueChange: (value: string) => void
  customOption?: {
    value: string
    label: string
    placeholder: string
  }
  customValue?: string
  onCustomValueChange?: (value: string) => void
  advanceOnSelect?: boolean
  submitLabel: string
  loadingLabel?: string
  onSubmit: (value: string) => void
  secondaryLabel?: string
  secondaryMobileOnly?: boolean
  onSecondaryAction?: () => void
  footerNote?: ReactNode
  refreshLabel?: string
  onRefresh?: () => void
  refreshing?: boolean
  status?: OnboardingSelectDialogStatus
  feedback?: string
  disabled?: boolean
  dismissible?: boolean
  testId?: string
  optionTestId?: (value: string) => string
}

function optionId(baseId: string, value: string) {
  return `${baseId}-${value.replace(/[^a-zA-Z0-9_-]/g, "-")}`
}

export function OnboardingSelectDialog({
  open,
  onOpenChange,
  step,
  title,
  description,
  options,
  value,
  onValueChange,
  customOption,
  customValue = "",
  onCustomValueChange,
  submitLabel,
  advanceOnSelect = false,
  loadingLabel = "Saving…",
  onSubmit,
  secondaryLabel,
  secondaryMobileOnly = false,
  onSecondaryAction,
  footerNote,
  refreshLabel = "Refresh options",
  onRefresh,
  refreshing = false,
  status = "idle",
  feedback,
  disabled = false,
  dismissible = false,
  testId,
  optionTestId,
}: OnboardingSelectDialogProps) {
  const id = useId()
  const primaryOptions = options.filter((option) => !option.advanced)
  const advancedOptions = options.filter((option) => option.advanced)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const advancedExpanded = showAdvanced || advancedOptions.some((option) => option.value === value)
  const busy = status === "loading" || refreshing
  const locked = disabled || busy || status === "success"
  const customSelected = value === customOption?.value
  const submittedValue = customSelected ? customValue.trim() : value
  const canSubmit = Boolean(submittedValue)
  const invalid = status === "error"

  const handleValueChange = (nextValue: string) => {
    if (locked) return
    const nextState = selectOnboardingOption(
      { value, customValue },
      nextValue,
      customOption?.value,
    )
    onValueChange(nextState.value)
    if (advanceOnSelect && nextState.value && nextState.value !== customOption?.value) onSubmit(nextState.value)
    if (nextState.customValue !== customValue) {
      onCustomValueChange?.(nextState.customValue)
    }
  }

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSubmit || locked) return
    onSubmit(submittedValue)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen || dismissible) onOpenChange(nextOpen)
      }}
    >
      <DialogContent
        data-testid={testId}
        showCloseButton={dismissible}
        className="flex max-h-[calc(var(--app-overlay-safe-height)-2rem)] flex-col gap-0 overflow-hidden border-0 p-0 shadow-(--e2) ring-0 sm:max-w-xl"
        initialFocus={false}
        aria-busy={busy}
      >
        <ScrollArea
          className="flex min-h-0 flex-1 flex-col"
          viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
        >
        <form onSubmit={handleSubmit}>
          <DialogHeader className="gap-4 px-4 pt-4 pb-4 sm:px-6 sm:pt-6 sm:pb-6">
            {step ? (
              <OnboardingProgress current={step.current} total={step.total} />
            ) : null}
            {onRefresh ? (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-11 px-2 text-muted-foreground sm:h-8"
                  onClick={onRefresh}
                  disabled={locked}
                >
                  <RefreshCwIcon
                    className={cn(refreshing && "animate-spin motion-reduce:animate-none")}
                  />
                  {refreshLabel}
                </Button>
              </div>
            ) : null}
            <div className="flex flex-col gap-2">
              <DialogTitle className="text-2xl leading-tight font-semibold tracking-tight">
                {title}
              </DialogTitle>
              {description ? (
                <DialogDescription className="max-w-[56ch] leading-relaxed">
                  {description}
                </DialogDescription>
              ) : null}
              {advanceOnSelect && secondaryLabel && onSecondaryAction ? (
                <div className={cn("pt-1", secondaryMobileOnly && "sm:hidden")}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-9 rounded-full px-3.5 text-xs font-medium text-foreground"
                    onClick={onSecondaryAction}
                    disabled={busy}
                  >
                    {secondaryLabel}
                  </Button>
                </div>
              ) : null}
            </div>
          </DialogHeader>

          <div className="px-4 pb-4 sm:px-6 sm:pb-6">
            <FieldSet disabled={locked}>
              <RadioGroup
                value={value}
                onValueChange={handleValueChange}
                disabled={locked}
                aria-invalid={invalid || undefined}
                aria-label={title}
                className="gap-3"
              >
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {primaryOptions.map((option) => {
                  const itemId = optionId(id, option.value)
                  const selected = value === option.value
                  const OptionIcon = option.icon
                  return (
                    <FieldLabel
                      key={option.value}
                      data-testid={optionTestId?.(option.value)}
                      htmlFor={itemId}
                      data-disabled={option.disabled || locked || undefined}
                      data-selected={selected || undefined}
                      className={cn(
                        "stagger-fade min-h-14 cursor-pointer justify-center rounded-lg border-0 bg-transparent px-2 py-3 text-left shadow-none transition-colors duration-150 has-[>[data-slot=field]]:rounded-lg has-[>[data-slot=field]]:border-0 *:data-[slot=field]:p-0 hover:bg-accent/50 active:bg-accent has-focus-visible:ring-3 has-focus-visible:ring-ring/40 data-[disabled=true]:cursor-not-allowed data-[disabled=true]:bg-muted/40 data-[disabled=true]:text-muted-foreground",
                        selected && "bg-accent",
                      )}
                    >
                      <Field
                        orientation="horizontal"
                        className="items-center gap-3 has-[>[data-slot=field-content]]:items-center"
                      >
                        <RadioGroupItem
                          id={itemId}
                          value={option.value}
                          disabled={option.disabled || locked}
                          aria-invalid={invalid || undefined}
                          className="shrink-0"
                        />
                        <span
                          aria-hidden
                          className="grid size-5 shrink-0 place-items-center text-foreground"
                        >
                          {option.provider ? (
                            <ProviderLogo provider={option.provider} className="size-5" />
                          ) : OptionIcon ? (
                            <OptionIcon className="size-5" />
                          ) : (
                            <span className="text-xs font-semibold uppercase">
                              {option.label.slice(0, 1)}
                            </span>
                          )}
                        </span>
                        <FieldContent>
                          <FieldTitle>{option.label}</FieldTitle>
                          {option.description ? (
                            <FieldDescription className="text-xs">{option.description}</FieldDescription>
                          ) : null}
                        </FieldContent>
                      </Field>
                    </FieldLabel>
                  )
                })}
                </div>

                {advancedOptions.length > 0 ? (
                  <div className="flex flex-col gap-2 pt-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-expanded={advancedExpanded}
                      onClick={() => setShowAdvanced((open) => !open)}
                      className="-ml-2 h-11 w-fit gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground sm:h-8"
                    >
                      <ChevronDown
                        aria-hidden
                        className={cn(
                          "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                          advancedExpanded ? "rotate-0" : "-rotate-90",
                        )}
                      />
                      More AI agents ({advancedOptions.length})
                    </Button>
                    {advancedExpanded ? (
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {advancedOptions.map((option) => {
                          const itemId = optionId(id, option.value)
                          const selected = value === option.value
                          const OptionIcon = option.icon
                          return (
                            <FieldLabel
                              key={option.value}
                              data-testid={optionTestId?.(option.value)}
                              htmlFor={itemId}
                              data-disabled={option.disabled || locked || undefined}
                              data-selected={selected || undefined}
                              className={cn(
                                "stagger-fade min-h-14 cursor-pointer justify-center rounded-lg border-0 bg-transparent px-2 py-3 text-left shadow-none transition-colors duration-150 has-[>[data-slot=field]]:rounded-lg has-[>[data-slot=field]]:border-0 *:data-[slot=field]:p-0 hover:bg-accent/50 active:bg-accent has-focus-visible:ring-3 has-focus-visible:ring-ring/40 data-[disabled=true]:cursor-not-allowed data-[disabled=true]:bg-muted/40 data-[disabled=true]:text-muted-foreground",
                                selected && "bg-accent",
                              )}
                            >
                              <Field
                                orientation="horizontal"
                                className="items-center gap-3 has-[>[data-slot=field-content]]:items-center"
                              >
                                <RadioGroupItem
                                  id={itemId}
                                  value={option.value}
                                  disabled={option.disabled || locked}
                                  aria-invalid={invalid || undefined}
                                  className="shrink-0"
                                />
                                <span
                                  aria-hidden
                                  className="grid size-5 shrink-0 place-items-center text-foreground"
                                >
                                  {option.provider ? (
                                    <ProviderLogo provider={option.provider} className="size-5" />
                                  ) : OptionIcon ? (
                                    <OptionIcon className="size-5" />
                                  ) : (
                                    <span className="text-xs font-semibold uppercase">
                                      {option.label.slice(0, 1)}
                                    </span>
                                  )}
                                </span>
                                <FieldContent>
                                  <FieldTitle>{option.label}</FieldTitle>
                                  {option.description ? (
                                    <FieldDescription className="text-xs">{option.description}</FieldDescription>
                                  ) : null}
                                </FieldContent>
                              </Field>
                            </FieldLabel>
                          )
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : null}

              </RadioGroup>

              {customOption ? (
                <Field className="pt-1">
                  <FieldLabel
                    htmlFor={optionId(id, `${customOption.value}-input`)}
                    className="flex min-h-14 w-full items-center gap-3 px-2 text-sm font-medium"
                  >
                    <PencilIcon aria-hidden className="size-5 shrink-0" />
                    <span className="shrink-0">{customOption.label}</span>
                    <Input
                      data-testid={optionTestId?.(customOption.value)}
                      id={optionId(id, `${customOption.value}-input`)}
                      value={customValue}
                      onChange={(event) => {
                        const nextState = changeOnboardingCustomValue(
                          event.target.value,
                          customOption.value,
                        )
                        onValueChange(nextState.value)
                        onCustomValueChange?.(nextState.customValue)
                      }}
                      placeholder={customOption.placeholder}
                      autoComplete="organization-title"
                      disabled={locked}
                      aria-invalid={(customSelected && invalid) || undefined}
                      className={cn(
                        "h-9 min-w-0 max-w-xs flex-1 rounded-none border-0 border-b bg-transparent px-0 shadow-none focus-visible:border-foreground focus-visible:ring-0 disabled:bg-transparent dark:bg-transparent dark:disabled:bg-transparent",
                        customSelected ? "border-foreground" : "border-input",
                      )}
                    />
                  </FieldLabel>
                </Field>
              ) : null}
            </FieldSet>

            {feedback ? (
              <div aria-live="polite" className="mt-4 flex items-start gap-2 text-sm">
                {status === "error" ? <FieldError>{feedback}</FieldError> : null}
                {status === "success" ? (
                  <p className="flex items-center gap-2 text-foreground">
                    <CheckIcon className="mt-0.5 size-4 shrink-0" />
                    {feedback}
                  </p>
                ) : null}
              </div>
            ) : null}
            {footerNote ? <div className="mt-3">{footerNote}</div> : null}
          </div>

          {!advanceOnSelect ? (
            <DialogFooter className="m-0 rounded-none border-0 bg-transparent px-4 py-4 sm:px-6">
              {secondaryLabel && onSecondaryAction ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="h-11 sm:h-9"
                  onClick={onSecondaryAction}
                  disabled={busy}
                >
                  {secondaryLabel}
                </Button>
              ) : null}
              <Button
                type="submit"
                className="h-11 min-h-11 w-full sm:h-9 sm:min-h-9 sm:w-auto"
                disabled={!canSubmit || locked}
              >
                {status === "loading" ? (
                  <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" />
                ) : status === "success" ? (
                  <CheckIcon />
                ) : null}
                {status === "loading" ? loadingLabel : submitLabel}
              </Button>
            </DialogFooter>
          ) : null}
        </form>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
