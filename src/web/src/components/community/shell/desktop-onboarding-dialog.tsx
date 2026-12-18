"use client"

import { useCallback, useId, useState } from "react"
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
import {
  isDesktopOnboardingCompleted,
  useDesktopOnboardingCompleted,
  type DesktopOnboardingAgent,
  type DesktopOnboardingConnectStage,
  type DesktopOnboardingViewState,
} from "@/lib/community/desktop-onboarding"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import {
  rollbackWorkChannelOptimisticSend,
  settleWorkOptimisticLiveTurn,
} from "../work/use-work-thread-send"
import { rememberWorkRuntimeDefaults } from "../work/work-draft-store"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"

const CONNECT_STAGE_COPY: Record<DesktopOnboardingConnectStage, string | null> = {
  initial: null,
  calm: "First-time setup can take a little while…",
  patient: "Still getting things ready on this computer…",
  "skip-ready": "Taking longer than usual. You can keep waiting or skip for now.",
}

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
  onOpenChangeComplete,
}: {
  open: boolean
  state: DesktopOnboardingViewState
  onPickAgent?: (agent: DesktopOnboardingAgent) => void
  onRefresh?: () => void
  onRetry?: () => void
  onSkip?: () => void
  onOpenChangeComplete?: (open: boolean) => void
}) {
  const id = useId()
  const isConnecting = state.kind === "connecting"
  const connectStage: DesktopOnboardingConnectStage = isConnecting
    ? (state.stage ?? "initial")
    : "initial"
  const connectProgress = isConnecting
    ? Math.min(1, Math.max(0, state.progress ?? 0.22))
    : 0
  const connectProgressPercent = Math.round(connectProgress * 100)
  const connectReassurance = CONNECT_STAGE_COPY[connectStage]
  const isSkipReady = isConnecting && connectStage === "skip-ready"
  const dismissible = state.kind === "no-agents" || state.kind === "error" || isSkipReady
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
      onOpenChangeComplete={onOpenChangeComplete}
    >
      <DialogContent
        data-alook={DESKTOP_ONBOARDING_DIALOG_MARKER}
        data-testid={tid.desktopOnboardingDialog}
        data-state-kind={state.kind}
        showCloseButton={false}
        initialFocus={false}
        className={cn(
          isConnecting
            ? "gap-0 sm:max-w-88"
            : isPicking
              ? "gap-5 p-6 sm:max-w-115"
              : "gap-5 p-6 sm:max-w-100",
        )}
      >
        {state.kind === "connecting" ? (
          <div className="relative flex min-h-60 flex-col items-center justify-center text-center">
            <div
              data-slot="desktop-onboarding-connecting-stack"
              className={cn(
                "flex w-full flex-col items-center gap-2 transition-transform duration-300 ease-out motion-reduce:transition-none",
                isSkipReady ? "-translate-y-5" : "translate-y-1.5",
              )}
            >
              <div className="flex h-24 w-32 items-center justify-center">
                <AlookLoading size={128} label="Setting up" />
              </div>
              <DialogTitle>
                <span className="block font-brand text-3xl leading-tight font-bold tracking-tight text-primary">
                  Setting up…
                </span>
              </DialogTitle>
              <DialogDescription className="sr-only">Setting up Alook</DialogDescription>
              <div
                role="progressbar"
                aria-label="Setup progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={connectProgressPercent}
                data-slot="desktop-onboarding-progress"
                className="mt-1 h-1.5 w-full max-w-60 overflow-hidden rounded-full border border-border/60"
                style={{
                  background: "var(--surface-recessed)",
                  boxShadow: "var(--surface-recessed-shadow)",
                }}
              >
                <div
                  data-slot="desktop-onboarding-progress-fill"
                  className="h-full w-full origin-left rounded-full bg-primary will-change-transform transition-transform duration-700 ease-out motion-reduce:transition-none"
                  style={{ transform: `scaleX(${connectProgress})` }}
                />
              </div>
              <p
                role="status"
                aria-live="polite"
                data-slot="desktop-onboarding-reassurance"
                className="flex min-h-11 max-w-[30ch] items-start justify-center pt-0.5 text-center text-xs leading-relaxed text-muted-foreground text-balance"
              >
                {connectReassurance}
              </p>
            </div>
            <div
              aria-hidden={!isSkipReady || undefined}
              className={cn(
                "absolute inset-x-0 -bottom-1.5 flex justify-center transition-transform duration-300 ease-out motion-reduce:transition-none",
                isSkipReady ? "translate-y-0" : "pointer-events-none translate-y-2",
              )}
            >
              <span
                className={cn(
                  "inline-flex transition-opacity duration-300 ease-out motion-reduce:transition-none",
                  isSkipReady ? "opacity-100" : "opacity-0",
                )}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  tabIndex={isSkipReady ? 0 : -1}
                  className="h-8 text-xs text-muted-foreground hover:text-foreground"
                  data-testid={isSkipReady ? tid.desktopOnboardingSkip : undefined}
                  onClick={isSkipReady ? onSkip : undefined}
                >
                  Skip for now
                </Button>
              </span>
            </div>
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
  onOpenChangeComplete,
}: {
  accountId: string
  hasActiveShellOverlay: boolean
  onOpenChangeComplete?: (open: boolean) => void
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
      onOpenChangeComplete={onOpenChangeComplete}
    />
  )
}

function DesktopOnboardingPromptGate({
  accountId,
  hasActiveShellOverlay,
}: {
  accountId: string
  hasActiveShellOverlay: boolean
}) {
  const completed = useDesktopOnboardingCompleted(accountId)
  const [keepMounted, setKeepMounted] = useState(() => !completed)

  const handleOpenChangeComplete = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen && isDesktopOnboardingCompleted(accountId)) {
        setKeepMounted(false)
      }
    },
    [accountId],
  )

  if (completed && !keepMounted) {
    return null
  }

  return (
    <DesktopOnboardingPromptLive
      accountId={accountId}
      hasActiveShellOverlay={hasActiveShellOverlay}
      onOpenChangeComplete={handleOpenChangeComplete}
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
    <DesktopOnboardingPromptGate
      key={accountId}
      accountId={accountId}
      hasActiveShellOverlay={hasActiveShellOverlay}
    />
  )
}
