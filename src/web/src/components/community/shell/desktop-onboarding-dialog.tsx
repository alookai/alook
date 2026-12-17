"use client"

import { useId } from "react"
import { isDesktop, isTauri } from "@alook/shared"
import { Loader2, RefreshCw } from "@/components/icons/lucide"
import { AlookLoading } from "@/components/brand/alook-loading/alook-loading"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Field,
  FieldContent,
  FieldLabel,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  DESKTOP_ONBOARDING_DIALOG_MARKER,
  useDesktopOnboarding,
} from "@/hooks/community/use-desktop-onboarding"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import type {
  DesktopOnboardingAgent,
  DesktopOnboardingViewState,
} from "@/lib/community/desktop-onboarding"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import {
  rollbackWorkChannelOptimisticSend,
  settleWorkOptimisticLiveTurn,
} from "../work/use-work-thread-send"
import { rememberWorkRuntimeDefaults } from "../work/work-draft-store"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"

function DesktopOnboardingEmblem() {
  return (
    <div
      data-slot="desktop-onboarding-emblem"
      className="grid size-16 place-items-center rounded-2xl p-2"
      style={{
        background: "var(--surface-recessed)",
        boxShadow: "var(--surface-recessed-shadow)",
      }}
    >
      <AlookLogoMark className="size-12" />
    </div>
  )
}

export function DesktopOnboardingDialog({
  open,
  state,
  onPickAgent,
  onRefresh,
  onRetry,
  onSkip,
}: {
  open: boolean
  state: DesktopOnboardingViewState
  onPickAgent?: (agent: DesktopOnboardingAgent) => void
  onRefresh?: () => void
  onRetry?: () => void
  onSkip?: () => void
}) {
  const id = useId()
  const dismissible = state.kind === "no-agents" || state.kind === "error"
  const isConnecting = state.kind === "connecting"
  const isPicking = state.kind === "pick-agent"
  const isStarting = isPicking && Boolean(state.startingAgentId)

  return (
    <Dialog
      open={open}
      disablePointerDismissal={!dismissible}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) return
        if (!dismissible) {
          details.cancel()
          return
        }
        onSkip?.()
      }}
    >
      <DialogContent
        data-alook={DESKTOP_ONBOARDING_DIALOG_MARKER}
        data-testid={tid.desktopOnboardingDialog}
        data-state-kind={state.kind}
        showCloseButton={false}
        initialFocus={false}
        className={cn(
          isConnecting
            ? "gap-2 px-6 py-7 sm:max-w-85"
            : isPicking
              ? "gap-5 p-6 sm:max-w-115"
              : "gap-5 p-6 sm:max-w-100",
        )}
      >
        {state.kind === "connecting" ? (
          <div className="flex flex-col items-center gap-2.5 pb-1 text-center">
            <div className="flex h-24 w-32 items-center justify-center">
              <AlookLoading size={128} label="Setting up" />
            </div>
            <DialogTitle className="text-base font-medium text-foreground">
              Setting up…
            </DialogTitle>
            <DialogDescription className="sr-only">Setting up Alook</DialogDescription>
          </div>
        ) : state.kind === "pick-agent" ? (
          <>
            <DialogHeader className="gap-1.5 text-left">
              <DialogTitle className="text-xl leading-tight font-semibold tracking-tight">
                Pick an agent
              </DialogTitle>
              <DialogDescription className="leading-relaxed">
                Choose one to get started.
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-3">
              <FieldSet disabled={isStarting}>
                <RadioGroup
                  value={state.startingAgentId ?? ""}
                  onValueChange={(nextId) => {
                    if (isStarting || typeof nextId !== "string") return
                    const agent = state.agents.find((item) => item.id === nextId)
                    if (agent) onPickAgent?.(agent)
                  }}
                  disabled={isStarting}
                  aria-label="Pick an agent"
                >
                  <div
                    className={cn(
                      "grid gap-2",
                      state.agents.length === 1 ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2",
                    )}
                  >
                    {state.agents.map((agent) => {
                      const itemId = `${id}-${agent.id}`
                      const active = state.startingAgentId === agent.id
                      return (
                        <FieldLabel
                          key={agent.id}
                          htmlFor={itemId}
                          data-testid={tid.desktopOnboardingAgentOption(agent.id)}
                          data-starting={active ? "true" : undefined}
                          data-selected={active || undefined}
                          data-disabled={isStarting || undefined}
                          className={cn(
                            "min-h-14 cursor-pointer justify-center rounded-lg border-0 bg-transparent px-3 py-3 text-left shadow-none transition-colors duration-150 has-[>[data-slot=field]]:rounded-lg has-[>[data-slot=field]]:border-0 *:data-[slot=field]:p-0 hover:bg-accent/50 active:bg-accent has-focus-visible:ring-3 has-focus-visible:ring-ring/40 data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-50",
                            active && "bg-accent opacity-100",
                          )}
                        >
                          <Field
                            orientation="horizontal"
                            className="items-center gap-3 has-[>[data-slot=field-content]]:items-center"
                          >
                            <RadioGroupItem
                              id={itemId}
                              value={agent.id}
                              disabled={isStarting}
                              className="shrink-0"
                            />
                            <span
                              aria-hidden="true"
                              className="grid size-5 shrink-0 place-items-center text-foreground"
                            >
                              <ProviderLogo provider={agent.id} className="size-5" />
                            </span>
                            <FieldContent className="min-w-0 flex-row items-center justify-between gap-2">
                              <FieldTitle className="truncate">{agent.label}</FieldTitle>
                              {active ? (
                                <Loader2
                                  aria-hidden="true"
                                  className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                                />
                              ) : null}
                            </FieldContent>
                          </Field>
                        </FieldLabel>
                      )
                    })}
                  </div>
                </RadioGroup>
              </FieldSet>
              {state.error ? (
                <p role="alert" className="text-xs text-destructive">
                  {state.error}
                </p>
              ) : null}
            </div>
          </>
        ) : state.kind === "no-agents" ? (
          <>
            <div className="flex flex-col items-center gap-4">
              <DesktopOnboardingEmblem />
              <DialogHeader className="items-center gap-1.5 text-center">
                <DialogTitle>No coding agent found</DialogTitle>
                <DialogDescription className="max-w-[32ch] text-balance leading-relaxed">
                  Install Claude Code, Codex, or Gemini CLI, then refresh.
                </DialogDescription>
              </DialogHeader>
            </div>

            <div className="flex flex-col items-center gap-2">
              <Button
                type="button"
                size="lg"
                className="h-10 w-full"
                data-testid={tid.desktopOnboardingRefresh}
                disabled={state.refreshing}
                onClick={onRefresh}
              >
                <RefreshCw
                  aria-hidden="true"
                  className={cn(
                    "size-4",
                    state.refreshing && "animate-spin motion-reduce:animate-none",
                  )}
                />
                {state.refreshing ? "Refreshing…" : "Refresh"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9 text-xs text-muted-foreground hover:text-foreground"
                data-testid={tid.desktopOnboardingSkip}
                onClick={onSkip}
              >
                Skip for now
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-col items-center gap-4">
              <DesktopOnboardingEmblem />
              <DialogHeader className="items-center gap-1.5 text-center">
                <DialogTitle>Couldn&apos;t finish setup</DialogTitle>
                <DialogDescription className="max-w-[34ch] text-balance leading-relaxed">
                  {state.message}
                </DialogDescription>
              </DialogHeader>
            </div>

            <div className="flex flex-col items-center gap-2">
              <Button
                type="button"
                size="lg"
                className="h-10 w-full"
                data-testid={tid.desktopOnboardingRetry}
                disabled={state.retrying}
                onClick={onRetry}
              >
                <RefreshCw
                  aria-hidden="true"
                  className={cn(
                    "size-4",
                    state.retrying && "animate-spin motion-reduce:animate-none",
                  )}
                />
                {state.retrying ? "Setting up…" : "Try again"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9 text-xs text-muted-foreground hover:text-foreground"
                data-testid={tid.desktopOnboardingSkip}
                onClick={onSkip}
              >
                Skip for now
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function DesktopOnboardingPromptLive({
  accountId,
  hasActiveShellOverlay,
}: {
  accountId: string
  hasActiveShellOverlay: boolean
}) {
  const {
    sessionActive,
    viewState,
    handlePickAgent,
    handleRefresh,
    handleRetry,
    handleSkip,
  } = useDesktopOnboarding({
    accountId,
    hasActiveShellOverlay,
    rememberRuntimeDefaults: rememberWorkRuntimeDefaults,
    settleOptimisticLiveTurn: settleWorkOptimisticLiveTurn,
    rollbackOptimisticSend: rollbackWorkChannelOptimisticSend,
  })

  if (!sessionActive) return null

  return (
    <DesktopOnboardingDialog
      open={sessionActive}
      state={viewState}
      onPickAgent={(agent) => {
        void handlePickAgent(agent)
      }}
      onRefresh={handleRefresh}
      onRetry={handleRetry}
      onSkip={handleSkip}
    />
  )
}

export function DesktopOnboardingPrompt({
  accountId,
  hasActiveShellOverlay = false,
}: {
  accountId: string
  hasActiveShellOverlay?: boolean
}) {
  const hydratedClient = useHydratedClient()
  const isPreview = useCommunityPreviewNavigation()
  const registry = useOptionalCommunityDbRegistry()

  if (!hydratedClient || isPreview || !registry || !isTauri() || !isDesktop()) {
    return null
  }

  return (
    <DesktopOnboardingPromptLive
      accountId={accountId}
      hasActiveShellOverlay={hasActiveShellOverlay}
    />
  )
}
