"use client"

import { useEffect, useId, useMemo } from "react"
import { community_bots_reasoning_effort_label } from "#paraglide/messages/community_bots_reasoning_effort_label"
import {
  formatReasoningEffortLabel,
  releaseVersionGte,
  resolveReasoningEffort,
  type ReasoningEffort,
  type RuntimeReasoningDescriptor,
} from "@alook/shared"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { tid } from "@/lib/community/testids"
import { BotSelectMenuContent, BotSelectMenuItem } from "./bot-select-menu"

const DEFAULT_VALUE = "__default__"
const REASONING_CATALOG_MIN_DAEMON_VERSION = "0.1.25"

export function ReasoningEffortField({
  runtime,
  model,
  daemonVersion,
  value,
  onChange,
  disabled,
}: {
  runtime: RuntimeReasoningDescriptor | null
  model: string | null
  daemonVersion?: string
  value: ReasoningEffort | null
  onChange: (value: ReasoningEffort | null) => void
  disabled?: boolean
}) {
  const resolution = useMemo(
    () => resolveReasoningEffort(runtime, model, value),
    [runtime, model, value],
  )

  useEffect(() => {
    if (resolution.options.length > 0 && !resolution.supported && value !== null) {
      onChange(null)
    }
  }, [onChange, resolution.options.length, resolution.supported, value])

  const defaultLabel = "Default"
  const options = value && !resolution.options.some((option) => option.value === value)
    ? [...resolution.options, { value }]
    : resolution.options
  const items = [
    { value: DEFAULT_VALUE, label: defaultLabel },
    ...options.map((option) => ({
      value: option.value,
      label: formatReasoningEffortLabel(option.value),
    })),
  ]
  const selected = value ?? DEFAULT_VALUE
  const selectedDescription = value
    ? resolution.options.find((option) => option.value === value)?.description
    : undefined
  const unavailable = resolution.options.length === 0
  const needsCatalogUpgrade = unavailable
    && daemonVersion !== undefined
    && !releaseVersionGte(daemonVersion, REASONING_CATALOG_MIN_DAEMON_VERSION)
  const help = needsCatalogUpgrade
    ? "Update this machine in Machines to adjust thinking effort."
    : unavailable
      ? "Not adjustable for this AI agent and model."
      : value === null
        ? "Controls how deeply this bot thinks before replying. Default lets the AI agent choose automatically."
        : selectedDescription ?? "Higher thinks longer for harder tasks. Lower replies faster."

  const triggerId = useId()
  const helpId = useId()

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={triggerId} className="text-xs text-muted-foreground">
        {community_bots_reasoning_effort_label()}
      </Label>
      <Select
        items={items}
        value={selected}
        onValueChange={(next: string | null) => {
          onChange(!next || next === DEFAULT_VALUE ? null : next)
        }}
        disabled={disabled || unavailable}
      >
        <SelectTrigger
          id={triggerId}
          aria-label={community_bots_reasoning_effort_label()}
          data-testid={tid.botReasoningEffort}
          className="w-full data-[size=default]:h-11 sm:data-[size=default]:h-8"
          aria-describedby={helpId}
        >
          <SelectValue placeholder={defaultLabel} />
        </SelectTrigger>
        <BotSelectMenuContent>
          <BotSelectMenuItem value={DEFAULT_VALUE}>{defaultLabel}</BotSelectMenuItem>
          {options.map((option) => (
            <BotSelectMenuItem key={option.value} value={option.value}>
              {formatReasoningEffortLabel(option.value)}
            </BotSelectMenuItem>
          ))}
        </BotSelectMenuContent>
      </Select>
      <p id={helpId} className="text-xs text-muted-foreground">
        {help}
      </p>
    </div>
  )
}
