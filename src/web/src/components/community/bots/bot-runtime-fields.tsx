"use client"
import type { BotRuntimeOption } from "@/lib/community/bots/machines"

import type { ComponentProps } from "react"
import { agents_hub_dir_heading_accent } from "#paraglide/messages/agents_hub_dir_heading_accent"
import { community_bots_runtime_empty_hint } from "#paraglide/messages/community_bots_runtime_empty_hint"
import { community_bots_runtime_unavailable } from "#paraglide/messages/community_bots_runtime_unavailable"
import {
  community_shell_rail_offline_machines_open,
} from "#paraglide/messages/community_shell_rail_offline_machines_open"
import { useRuntimeModels } from "@/hooks/community/use-runtime-models"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { FieldLabel } from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { cn } from "@/lib/utils"
import { tid } from "@/lib/community/testids"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { ModelField } from "./model-field"
import { ReasoningEffortField } from "./reasoning-effort-field"
import type {
  ReasoningEffort,
} from "@alook/shared"

const ignoreReasoningEffortChange = () => {}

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

  function selectRuntime(next: string) {
    if (next === runtime) return
    onRuntimeChange(next)
    onModelChange(null)
    onReasoningEffortChange(null)
  }

  return (
    <>
      <div className="flex flex-col gap-2">
        <Label className="text-xs text-muted-foreground">{agents_hub_dir_heading_accent()}</Label>
        {options.length === 0 ? (
          <div
            data-slot="bot-runtime-empty"
            className="flex flex-col items-start gap-2.5 rounded-lg bg-muted/35 p-3"
          >
            <p className="text-xs leading-relaxed text-muted-foreground">
              {community_bots_runtime_empty_hint()}
            </p>
            {onOpenMachines ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-8"
                onClick={onOpenMachines}
              >
                {community_shell_rail_offline_machines_open()}
              </Button>
            ) : null}
          </div>
        ) : (
          <RadioGroup
            value={runtime}
            name={radioName}
            onValueChange={(value) => selectRuntime(value as string)}
            className="flex flex-col gap-2"
            aria-label={agents_hub_dir_heading_accent()}
            data-testid={tid.botProviderPicker}
          >
            {options.map((option) => {
              const selected = runtime === option.id
              const disabled = option.unhealthy && (disableUnhealthyOptions || !selected)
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
                  <span className="text-sm">{runtimeLabel(option.id)}</span>
                  {option.unhealthy && (
                    <span className="ml-auto text-xs text-muted-foreground">
                      {community_bots_runtime_unavailable()}
                    </span>
                  )}
                </FieldLabel>
              )
            })}
          </RadioGroup>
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
