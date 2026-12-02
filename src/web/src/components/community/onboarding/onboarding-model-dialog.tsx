"use client"

import type { CommunityMachineRuntime } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { ProviderLogo } from "@/components/provider-logo"
import { useRuntimeModels } from "@/hooks/community/use-runtime-models"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, OnboardingProgress } from "./onboarding-surface"
import { ModelField } from "../bots/model-field"
import { validateBotModel } from "../bots/bot-form-validation"
import { ONBOARDING_HARNESSES } from "./onboarding-form-options"

function MachineOnboardingModelField({
  machineId,
  runtime,
  model,
  onModelChange,
  error,
}: {
  machineId: string
  runtime: Pick<CommunityMachineRuntime, "id" | "reasoning">
  model: string | null
  onModelChange: (model: string | null) => void
  error?: string
}) {
  const discovery = useRuntimeModels(machineId, runtime.id)
  return <ModelField runtime={runtime} value={model} onChange={onModelChange} error={error} discovery={discovery} />
}

export function OnboardingModelDialog({ machineId, runtime, model, onModelChange, onContinue, onExit, onAgentSetup }: {
  machineId?: string | null
  runtime: Pick<CommunityMachineRuntime, "id" | "reasoning">
  model: string | null
  onModelChange: (model: string | null) => void
  onExit?: () => void
  onAgentSetup?: () => void
  onContinue: () => void
}) {
  const error = validateBotModel(model, runtime.id)
  const backendLabel = ONBOARDING_HARNESSES.find((option) => option.value === runtime.id)?.label ?? runtime.id
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onExit?.() }}>
      <DialogContent showCloseButton={Boolean(onExit)} className="flex max-h-[calc(var(--app-overlay-safe-height)-2rem)] flex-col gap-0 overflow-hidden border-0 p-0 shadow-(--e2) ring-0 sm:max-w-md">
        <ScrollArea
          className="flex min-h-0 flex-1 flex-col"
          viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
        >
        <form onSubmit={(event) => { event.preventDefault(); if (!error) onContinue() }}>
          <DialogHeader className="gap-4 px-4 pt-4 pb-4 sm:px-6 sm:pt-6 sm:pb-6">
            <OnboardingProgress current={3} total={4} />
            <DialogTitle className="flex flex-wrap items-center gap-x-2 text-2xl leading-tight font-semibold tracking-tight">
              <span>Choose a model for your</span>
              <span className="inline-flex items-center gap-2 whitespace-nowrap"><ProviderLogo provider={runtime.id} className="size-5" />{backendLabel}</span>
            </DialogTitle>
            <DialogDescription>Your team’s bots will use this model. You can change it for each bot later.</DialogDescription>
          </DialogHeader>
          <div className="px-4 pb-4 sm:px-6 sm:pb-6">
            {machineId ? (
              <MachineOnboardingModelField
                key={`${machineId}:${runtime.id}`}
                machineId={machineId}
                runtime={runtime}
                model={model}
                onModelChange={onModelChange}
                error={model ? error : undefined}
              />
            ) : (
              <ModelField runtime={runtime} value={model} onChange={onModelChange} error={model ? error : undefined} />
            )}
          </div>
          <DialogFooter className="m-0 rounded-none border-0 bg-transparent px-4 py-4 sm:px-6">
            {onAgentSetup ? <Button type="button" variant="ghost" className="text-foreground h-11 sm:h-9" onClick={onAgentSetup}>Agent Setup</Button> : null}
            <Button type="submit" className="h-11 min-h-11 w-full sm:h-9 sm:min-h-9 sm:w-auto" disabled={Boolean(error)}>Continue</Button>
          </DialogFooter>
        </form>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
