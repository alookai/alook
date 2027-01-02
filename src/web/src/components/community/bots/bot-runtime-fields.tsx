"use client"
import type { BotRuntimeOption } from "@/lib/community/bots/machines"

import { useState, type ComponentProps } from "react"
import { agents_hub_dir_heading_accent } from "#paraglide/messages/agents_hub_dir_heading_accent"
import { auth_last_used } from "#paraglide/messages/auth_last_used"
import { community_bots_runtime_empty_hint } from "#paraglide/messages/community_bots_runtime_empty_hint"
import {
  community_bots_runtime_hidden_unavailable,
} from "#paraglide/messages/community_bots_runtime_hidden_unavailable"
import { community_bots_runtime_unavailable } from "#paraglide/messages/community_bots_runtime_unavailable"
import {
  community_shell_rail_offline_machines_open,
} from "#paraglide/messages/community_shell_rail_offline_machines_open"
import { useRuntimeModels } from "@/hooks/community/use-runtime-models"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { FieldLabel } from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { tid } from "@/lib/community/testids"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { ModelField } from "./model-field"
import { ReasoningEffortField } from "./reasoning-effort-field"
import type {
  ReasoningEffort,
} from "@alook/shared"

const ignoreReasoningEffortChange = () => {}
const MAX_STACKED_UNAVAILABLE_ICONS = 5

function HiddenUnavailableHint({
  items,
  inTonalSurface = false,
}: {
  items: BotRuntimeOption[]
  inTonalSurface?: boolean
}) {
  const [openMode, setOpenMode] = useState<"closed" | "hover" | "tap">("closed")
  const shown = items.slice(0, MAX_STACKED_UNAVAILABLE_ICONS)
  const overflowCount = items.length - shown.length
  const chipClass = cn(
    "grid size-5 place-items-center rounded-full ring-2",
    inTonalSurface ? "bg-card ring-muted dark:ring-popover" : "bg-muted ring-background",
  )

  return (
    <TooltipProvider delay={150}>
      <Tooltip
        open={openMode !== "closed"}
        onOpenChange={(nextOpen, details) => {
          if (nextOpen) setOpenMode((prev) => (prev === "closed" ? "hover" : prev))
          else if (details.reason === "trigger-hover" || details.reason === "trigger-focus") {
            setOpenMode((prev) => (prev === "hover" ? "closed" : prev))
          } else setOpenMode("closed")
        }}
      >
        <TooltipTrigger
          delay={80}
          closeOnClick={false}
          render={
            <button
              type="button"
              data-slot="bot-runtime-hidden-unavailable"
              onClick={() => setOpenMode((prev) => (prev === "tap" ? "closed" : "tap"))}
              className={cn(
                "alook-field-touch relative inline-flex w-fit max-w-full cursor-pointer touch-manipulation",
                "items-center gap-2 rounded-md py-0.5 text-left text-xs leading-snug text-muted-foreground",
                "transition-colors hover:text-foreground pointer-coarse:cursor-pointer",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              )}
            />
          }
        >
          <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden="true">
            {shown.map((opt) => (
              <span key={opt.id} className={chipClass}>
                <ProviderLogo provider={opt.id} className="size-3 opacity-80" />
              </span>
            ))}
            {overflowCount > 0 ? (
              <span className={cn(chipClass, "text-2xs font-medium tabular-nums text-muted-foreground")}>
                +{overflowCount}
              </span>
            ) : null}
          </span>
          <span className="min-w-0">
            {community_bots_runtime_hidden_unavailable({ count: String(items.length) })}
          </span>
        </TooltipTrigger>
        <TooltipContent data-touch-allowed="true" side="top" sideOffset={6} className="text-xs">
          {items.map((item) => runtimeLabel(item.id)).join(" · ")}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

export function BotRuntimeFields({
  options,
  runtime,
  model,
  daemonVersion,
  machineId,
  reasoningEffort = null,
  onRuntimeChange,
  onModelChange,
  onReasoningEffortChange = ignoreReasoningEffortChange,
  resetModelOnRuntimeChange = true,
  lastUsedRuntime = null,
  radioName = "edit-bot-runtime",
  motionTargetPrefix,
  modelMotionTarget,
  runtimeOptionClassName,
  modelClassName,
  runtimeError,
  modelError,
  modelMenu,
  disableUnhealthyOptions = false,
  onOpenMachines,
}: {
  options: BotRuntimeOption[]
  runtime: string
  model: string | null
  daemonVersion?: string
  machineId?: string
  reasoningEffort?: ReasoningEffort | null
  onRuntimeChange: (runtime: string) => void
  onModelChange: (model: string | null) => void
  onReasoningEffortChange?: (effort: ReasoningEffort | null) => void
  resetModelOnRuntimeChange?: boolean
  lastUsedRuntime?: string | null
  radioName?: string
  motionTargetPrefix?: string
  modelMotionTarget?: string
  runtimeOptionClassName?: (runtime: string) => string | undefined
  modelClassName?: string
  runtimeError?: string
  modelError?: string
  modelMenu?: ComponentProps<typeof ModelField>["menu"]
  disableUnhealthyOptions?: boolean
  onOpenMachines?: () => void
}) {
  const selectedRuntime = options.find((option) => option.id === runtime) ?? null
  const visibleOptions = options.filter((option) => !option.unhealthy || option.id === runtime)
  const orderedVisible = lastUsedRuntime
    ? [...visibleOptions].sort(
        (a, b) => Number(b.id === lastUsedRuntime && !b.unhealthy) - Number(a.id === lastUsedRuntime && !a.unhealthy),
      )
    : visibleOptions
  const hiddenUnavailable = options.filter((option) => option.unhealthy && option.id !== runtime)

  function selectRuntime(next: string) {
    if (next === runtime) return
    onRuntimeChange(next)
    if (resetModelOnRuntimeChange) {
      onModelChange(null)
      onReasoningEffortChange(null)
    }
  }

  return (
    <>
      <div className="flex flex-col gap-2">
        <Label className="text-xs text-muted-foreground">{agents_hub_dir_heading_accent()}</Label>
        {orderedVisible.length === 0 ? (
          <div
            data-slot="bot-runtime-empty"
            className="flex flex-col items-start gap-2.5 rounded-lg bg-muted/35 p-3"
          >
            {hiddenUnavailable.length > 0 ? (
              <HiddenUnavailableHint items={hiddenUnavailable} inTonalSurface />
            ) : null}
            <p className="text-xs leading-relaxed text-muted-foreground">
              {community_bots_runtime_empty_hint()}
            </p>
            {onOpenMachines ? (
              <Button
                type="button"
                variant="outline"
                onClick={onOpenMachines}
              >
                {community_shell_rail_offline_machines_open()}
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <RadioGroup
              value={runtime}
              name={radioName}
              onValueChange={(value) => selectRuntime(value as string)}
              className="flex flex-col gap-2"
              aria-label={agents_hub_dir_heading_accent()}
              data-testid={tid.botProviderPicker}
            >
              {orderedVisible.map((option) => {
                const selected = runtime === option.id
                const disabled = option.unhealthy && disableUnhealthyOptions
                const showLastUsed = Boolean(!option.unhealthy && lastUsedRuntime && option.id === lastUsedRuntime)
                return (
                  <FieldLabel
                    key={option.id}
                    variant="option"
                    data-selected={selected || undefined}
                    data-motion-target={
                      motionTargetPrefix ? `${motionTargetPrefix}-${option.id}` : undefined
                    }
                    className={cn(
                      "items-center p-2",
                      !disabled && !motionTargetPrefix && "stagger-fade",
                      disabled && "opacity-40 pointer-events-none",
                      runtimeOptionClassName?.(option.id),
                    )}
                  >
                    <RadioGroupItem
                      value={option.id}
                      disabled={disabled}
                      className="size-3.5"
                    />
                    <ProviderLogo provider={option.id} className="size-4 shrink-0" />
                    <span className="min-w-0 truncate text-sm leading-snug">{runtimeLabel(option.id)}</span>
                    {option.unhealthy ? (
                      <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                        {community_bots_runtime_unavailable()}
                      </span>
                    ) : showLastUsed ? (
                      <Badge
                        variant="secondary"
                        className="ml-auto shrink-0 font-normal text-muted-foreground"
                      >
                        {auth_last_used()}
                      </Badge>
                    ) : null}
                  </FieldLabel>
                )
              })}
            </RadioGroup>
            {hiddenUnavailable.length > 0 ? (
              <div className="pt-0.5">
                <HiddenUnavailableHint items={hiddenUnavailable} />
              </div>
            ) : null}
          </>
        )}
        {runtimeError ? <p className="text-xs text-destructive">{runtimeError}</p> : null}
      </div>
      {runtime ? (
        <div data-motion-target={modelMotionTarget} className={cn("mt-5 flex flex-col gap-5", modelClassName)}>
          {machineId ? (
            <MachineModelField key={`${machineId}:${runtime}`} machineId={machineId} runtime={selectedRuntime} value={model} onChange={onModelChange} error={modelError} />
          ) : (
            <ModelField menu={modelMenu} runtime={selectedRuntime} value={model} onChange={onModelChange} error={modelError} />
          )}
          <ReasoningEffortField
            runtime={selectedRuntime}
            model={model}
            daemonVersion={daemonVersion}
            value={reasoningEffort}
            onChange={onReasoningEffortChange}
          />
        </div>
      ) : null}
    </>
  )
}

function MachineModelField({ machineId, ...props }: ComponentProps<typeof ModelField> & { machineId: string }) {
  const discovery = useRuntimeModels(machineId, props.runtime?.id ?? "")
  return <ModelField {...props} discovery={discovery} />
}
