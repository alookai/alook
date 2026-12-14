"use client"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useCommunityRuntime } from "@/stores/community/runtime"

import { useCallback, useEffect } from "react"
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { communityKeys } from "@/lib/query-keys"
import { usePathname } from "next/navigation"

import {
  advanceCommunityOnboarding,
  finishCommunityOnboardingAgentSetup,
  readCommunityOnboardingState,
  recoverCommunityOnboardingHarness,
  skipCommunityOnboarding,
  startCommunityOnboarding,
  switchCommunityOnboardingHarness,
  switchCommunityOnboardingSetup,
  trackCommunityOnboardingPromptCopied,
  updateCommunityOnboardingInitialization,
  useCommunityOnboarding,
  useCommunityOnboardingCompletion,
  type CommunityOnboardingState,
} from "@/lib/community-onboarding"

import { IconButton } from "@/components/ui/icon-button"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Monitor, X } from "@/components/icons/lucide"
import { StepSlide } from "@/components/ui/step-slide"
import { OnboardingSurface } from "./onboarding-surface"
import { OnboardingDesktopConnect } from "./onboarding-desktop-connect"
import { OnboardingAgentDialog, type OnboardingAgentConnectedResult } from "./onboarding-agent-dialog"
import { OnboardingMachineDialog } from "./onboarding-machine-dialog"
import { findCachedActiveDmId } from "@/lib/community/channels/dm-cache"
import { useCreateOrGetDm } from "@/hooks/community/mutations"
import {
  ONBOARDING_HARNESSES,
  supportsAgentSetup,
} from "./onboarding-form-options"
import { beginOnboardingAnalytics } from "@/lib/product-analytics"
import { captureAnalyticsOwner } from "@/lib/analytics-owner"
import { initializeCommunityOnboarding } from "./initialize-community-onboarding"
import { tid } from "@/lib/community/testids"
import { useCurrentUser } from "@/contexts/community/current-user"
import { OnboardingSelectDialog } from "./onboarding-select-dialog"
import { OnboardingStatusDialog } from "./onboarding-status-dialog"
import { isDesktop, isTauri, requiresExplicitModel } from "@alook/shared"
import { useMachines } from "@/hooks/community/use-machines"
import { OnboardingModelDialog } from "./onboarding-model-dialog"
import { cn } from "@/lib/utils"

const DEFAULT_HARNESS_STATE: CommunityOnboardingState = { status: "active", stage: "harness" }

function harnessLabel(value?: string) {
  return ONBOARDING_HARNESSES.find((option) => option.value === value)?.label ?? "your AI agent"
}

function CommunityOnboardingSteps({
  state,
  dismissible,
  desktopNative,
  remoteSetup,
  onToggleRemoteSetup,
  onLimitReached,
  exploreMode,
  onExploreDemo,
  onReturnToConnect,
}: {
  state: CommunityOnboardingState
  dismissible: boolean
  desktopNative: boolean
  remoteSetup: boolean
  onToggleRemoteSetup: (remote: boolean) => void
  onLimitReached?: () => void
  exploreMode: boolean
  onExploreDemo: () => void
  onReturnToConnect: () => void
}) {
  const communityRuntime = useCommunityRuntime()
  const pathname = usePathname()
  const currentUser = useCurrentUser()
  const queryClient = useQueryClient()
  const origin = useCommunityMutationOrigin()
  const createOrGetDm = useCreateOrGetDm()
  const journeyIdentity = JSON.stringify([state.machineId, state.harness, state.model])
  const source = useCommunityViewSource(`onboarding:${journeyIdentity}`, state.stage === "initializing")
  const [harness, setHarness] = useAtom(useCreateAtom(""))
  const [model, setModel] = useAtom(useCreateAtom<string | null>(null))
  const requiredModel = requiresExplicitModel(state.harness)
  const totalSteps = requiredModel ? 4 : 3
  const { machines } = useMachines({ enabled: state.stage === "model" })
  const selectedRuntime = machines.find((machine) => machine.id === state.machineId)?.availableRuntimes?.find((runtime) => runtime.id === state.harness)
  useEffect(() => { setModel(null) }, [state.machineId, state.harness, setModel])
  const openInitializedButlerDm = useCallback((result: { dmChannelId: string }) => {
    const destination = `/c/me/${result.dmChannelId}`
    const assert = source.capture()
    assert()
    const current = readCommunityOnboardingState(communityRuntime)
    beginOnboardingAnalytics(
      currentUser.id,
      result.dmChannelId,
      captureAnalyticsOwner(communityRuntime.lifecycle),
      { setupMode: current?.setupMode ?? "manual", harness: current?.harness },
    )
    if (!communityRuntime.lifecycle.get().active) return
    try { assert() } catch { return }
    const navigatePath = communityRuntime.ui.get().uiHandlers.navigatePath
    if (!navigatePath) return
    updateCommunityOnboardingInitialization(communityRuntime, (current) => ({ ...current, pendingDestination: destination }))
    navigatePath(destination)
  }, [communityRuntime, currentUser.id, source])
  const commandKey = ["community", "onboarding-initialization", journeyIdentity] as const
  const pending = useMutationState({ filters: { mutationKey: commandKey, status: "pending" }, select: (mutation) => mutation.mutationId })
  const initialization = useMutation({
    mutationKey: commandKey,
    scope: { id: JSON.stringify(commandKey) },
    mutationFn: async ({ token, profileSnapshot, assert, input }: ReturnType<typeof origin.begin> & {
      assert: ReturnType<typeof source.capture>
      input: { machineId: string; runtime: string; model?: string | null }
    }) => {
      assert()
      const original = readCommunityOnboardingState(communityRuntime)
      const result = await initializeCommunityOnboarding({
        ...input,
        checkpoint: original?.initialization?.checkpoint,
        onCheckpoint: (checkpoint) => { assert(); updateCommunityOnboardingInitialization(communityRuntime, (current) => ({ ...current, checkpoint })) },
        onProgress: (step) => { assert(); updateCommunityOnboardingInitialization(communityRuntime, (current) => ({ ...current, step })) },
        services: {
          assert,
          request: (path, options) => origin.request(token, path, { ...options, signal: assert.signal, assertActive: assert }),
          publishBot: async (bot, requested) => {
            assert()
            await writeCommunityProfilePatches([{
              id: bot.id,
              identityAbout: { name: bot.name ?? requested.name, discriminator: bot.discriminator, kind: "bot" },
              avatar: { avatar: bot.image ?? requested.image, avatarVersion: bot.avatarVersion },
            }], origin.registry, { snapshot: profileSnapshot })
          },
        },
      })
      assert()
      updateCommunityOnboardingInitialization(communityRuntime, (current) => ({ ...current, result }))
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: communityKeys.bots(), exact: true }),
        queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true }),
      ])
      origin.assert(token)
      openInitializedButlerDm(result)
      return result
    },
  })
  const protocol = state.initialization
  const initializationCheckpoint = protocol?.checkpoint ?? {}
  const initializationStep = protocol?.step ?? "creating-butler"
  const initializationResult = protocol?.result ?? null
  const currentError = initialization.variables?.assert.signal === source.signal ? initialization.error : null
  const initializationError = currentError instanceof Error ? currentError.message : "We couldn’t finish setting up your butler."
  const initializationStatus = initializationResult ? "success" : pending.length ? "loading" : currentError && !(currentError instanceof DOMException && currentError.name === "AbortError") ? "error" : "idle"
  useCommunityOnboardingCompletion(pathname)

  const mutateInitialization = initialization.mutateAsync
  const runInitialization = useCallback(async () => {
    if (
      pending.length ||
      state.stage !== "initializing" ||
      !state.machineId ||
      !state.harness
    ) return

    const assert = source.tryCapture()
    if (!assert) return
    try {
      const original = origin.begin()
      assert()
      await mutateInitialization({
        ...original, assert,
        input: { machineId: state.machineId, runtime: state.harness, model: state.model },
      })
    } catch {}
  }, [pending.length, state, origin, source, mutateInitialization])

  useEffect(() => {
    if (state.stage === "initializing" && initializationStatus === "idle") {
      void runInitialization()
    }
  }, [initializationStatus, journeyIdentity, state.stage, source.signal, runInitialization])

  if (exploreMode) {
    return (
      <section data-testid="onboarding-explore-preview" className="flex flex-col gap-4 px-4 pt-2 pb-5 sm:px-6 sm:pb-6">
        <div className="flex flex-col gap-1.5">
          <h2 className="text-xl font-semibold tracking-tight text-foreground">
            See how a shared room works
          </h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            Explore an interactive room with people and AI agents now, and connect your computer whenever you&apos;re ready.
          </p>
        </div>
        <Card className="min-w-0 bg-background py-0">
          <iframe
            src="/c/demo"
            title="Interactive Alook workspace preview"
            className="block h-80 w-full border-0 sm:h-112"
          />
        </Card>
        <div className={cn("flex flex-col gap-2 sm:flex-row sm:items-center", dismissible ? "sm:justify-between" : "sm:justify-end")}>
          {dismissible ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-10 text-muted-foreground hover:text-foreground sm:h-9"
              onClick={() => {
                onReturnToConnect()
                skipCommunityOnboarding(communityRuntime)
              }}
            >
              Enter Alook
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            className="h-10 gap-1.5 sm:h-9"
            onClick={onReturnToConnect}
          >
            <Monitor className="size-3.5" aria-hidden="true" />
            Connect my computer
          </Button>
        </div>
      </section>
    )
  }

  if (state.stage === "harness") {
    if (desktopNative && !remoteSetup) {
      return (
        <OnboardingDesktopConnect
          onChooseAnotherComputer={() => onToggleRemoteSetup(true)}
          onConnectStart={() => {
            if (!readCommunityOnboardingState(communityRuntime)) {
              startCommunityOnboarding(communityRuntime)
            }
          }}
          onConnected={() => {
            if (!readCommunityOnboardingState(communityRuntime)) {
              startCommunityOnboarding(communityRuntime)
            }
            onToggleRemoteSetup(true)
          }}
          onLimitReached={onLimitReached}
        />
      )
    }
    return (
      <OnboardingSelectDialog
        open
        onOpenChange={(open) => { if (!open) skipCommunityOnboarding(communityRuntime) }}
        step={{ current: 1, total: 2 }}
        dismissible
        title="Connect your first computer"
        description="Pick an AI agent to link your machine and wake your butler."
        options={[...ONBOARDING_HARNESSES]}
        value={harness}
        onValueChange={setHarness}
        advanceOnSelect
        submitLabel="Continue"
        secondaryLabel="On mobile? Explore demo first"
        secondaryMobileOnly
        onSecondaryAction={onExploreDemo}
        footerNote={desktopNative ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ml-2 h-11 w-fit px-2 text-xs text-muted-foreground hover:text-foreground sm:h-8"
            onClick={() => onToggleRemoteSetup(false)}
          >
            Or connect this computer
          </Button>
        ) : undefined}
        onSubmit={(value) => {
          if (!readCommunityOnboardingState(communityRuntime)) {
            startCommunityOnboarding(communityRuntime)
          }
          advanceCommunityOnboarding(communityRuntime, "harness", "machine", { harness: value, setupMode: supportsAgentSetup(value) ? "agent" : "manual" })
        }}
        testId={tid.onboardingHarnessDialog}
        optionTestId={tid.onboardingHarnessOption}
      />
    )
  }

  if (state.stage === "machine" && state.setupMode === "agent" && supportsAgentSetup(state.harness)) {
    const agentHarness = state.harness
    return <OnboardingAgentDialog
      harness={state.harness ?? ""}
      harnessLabel={harnessLabel(state.harness)}
      onPromptCopied={() => trackCommunityOnboardingPromptCopied(communityRuntime)}
      onConnected={(result?: OnboardingAgentConnectedResult) => {
        const earlyExit = Boolean(result?.earlyExit)
        if (earlyExit) skipCommunityOnboarding(communityRuntime)
        else finishCommunityOnboardingAgentSetup(communityRuntime)
        void queryClient.invalidateQueries({ queryKey: communityKeys.bots(), exact: true })
        void queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true })
        if (!result?.botId) return
        const botId = result.botId
        const openButlerDm = async () => {
          let dmId = findCachedActiveDmId(queryClient, botId)
          if (!dmId) {
            try {
              const data = await createOrGetDm.mutateAsync({ userId: botId })
              dmId = data.conversation.id
            } catch {
              return
            }
          }
          if (!dmId || !communityRuntime.lifecycle.get().active) return
          if (!earlyExit) {
            beginOnboardingAnalytics(
              currentUser.id,
              dmId,
              captureAnalyticsOwner(communityRuntime.lifecycle),
              { setupMode: "agent", harness: agentHarness },
            )
          }
          communityRuntime.ui.get().uiHandlers.navigatePath?.(`/c/me/${dmId}`)
        }
        void openButlerDm()
      }}
      onChooseAgent={() => { setHarness(""); recoverCommunityOnboardingHarness(communityRuntime) }}
      onExploreDemo={onExploreDemo}
      onExit={() => skipCommunityOnboarding(communityRuntime)}
    />
  }

  if (state.stage === "machine") {
    return (
      <OnboardingMachineDialog
        open
        harness={state.harness ?? ""}
        harnessLabel={harnessLabel(state.harness)}
        totalSteps={totalSteps}
        onExit={() => skipCommunityOnboarding(communityRuntime)}
        onConnected={(machineId) => {
          advanceCommunityOnboarding(communityRuntime, "machine", requiredModel ? "model" : "initializing", { machineId, model: null })
        }}
        onChooseAnotherHarness={() => {
          setHarness("")
          recoverCommunityOnboardingHarness(communityRuntime)
        }}
        onSwitchHarness={(nextHarness) => {
          setHarness(nextHarness)
          switchCommunityOnboardingHarness(communityRuntime, nextHarness)
        }}
        onManageMachines={() => {
          skipCommunityOnboarding(communityRuntime)
        }}
        onExploreDemo={onExploreDemo}
      />
    )
  }

  if (state.stage === "model") {
    return (
      <OnboardingModelDialog
        machineId={state.machineId}
        onExit={() => skipCommunityOnboarding(communityRuntime)}
        runtime={selectedRuntime ?? { id: state.harness! }}
        model={model}
        onModelChange={setModel}
        onContinue={() => advanceCommunityOnboarding(communityRuntime, "model", "initializing", { model })}
      />
    )
  }

  if (state.stage === "initializing") {
    return (
      <OnboardingStatusDialog
        onExit={() => skipCommunityOnboarding(communityRuntime)}
        totalSteps={totalSteps}
        status={initializationStatus === "idle" ? "loading" : initializationStatus}
        currentStep={initializationStep}
        checkpoint={initializationCheckpoint}
        detail={
          initializationStatus === "error"
            ? initializationError
            : initializationStatus === "success"
              ? `${initializationResult?.botName ?? "Your butler"} is ready in your private chat.`
              : "Follow along as your butler comes online."
        }
        onRetry={() => void runInitialization()}
        onContinue={() => { if (initializationResult) openInitializedButlerDm(initializationResult) }}
      />
    )
  }

  return null
}

export function CommunityOnboardingForm({
  dismissible = false,
  onLimitReached,
}: {
  dismissible?: boolean
  onLimitReached?: () => void
} = {}) {
  const runtime = useCommunityRuntime()
  const rawState = useCommunityOnboarding()
  const [exploreMode, setExploreMode] = useAtom(useCreateAtom(false))
  const [remoteSetup, setRemoteSetup] = useAtom(useCreateAtom(false))
  const state = rawState ?? (dismissible ? null : DEFAULT_HARNESS_STATE)
  if (!state) return null
  const desktopNative = isTauri() && isDesktop()
  const selected = Boolean(state.harness)
  const agentSetup = supportsAgentSetup(state.harness)
  const mode = state.setupMode === "agent" && agentSetup ? "agent" : "manual"
  const showModeTabs = !exploreMode && selected && ["machine", "model"].includes(state.stage)
  const showHeader = exploreMode || showModeTabs || dismissible
  const desktopConnectStep = desktopNative && !remoteSetup && state.stage === "harness" && !exploreMode
  const stepKey = exploreMode
    ? "explore"
    : desktopConnectStep
      ? "desktop-connect"
      : `${state.stage}-${mode}`
  const stepOrder = exploreMode
    ? 9
    : desktopConnectStep
      ? -1
      : ["harness", "machine", "model", "initializing"].indexOf(state.stage) * 2 + (mode === "manual" ? 1 : 0)

  return (
    <section
      aria-label="Set up Alook"
      data-testid="onboarding-surface"
      data-alook="onboarding-surface"
      className={cn(
        "relative flex w-full min-w-0 flex-col rounded-xl bg-popover text-foreground text-popover-foreground shadow-(--e1) ring-1 ring-border/60 outline-none",
        exploreMode ? "max-w-4xl" : "max-w-xl",
      )}
    >
      <OnboardingSurface>
        {showHeader ? (
          <header
            data-slot="onboarding-card-header"
            className={cn(
              "flex shrink-0 items-center gap-4 px-4 pt-4 sm:px-6 sm:pt-6",
              showModeTabs || exploreMode ? "justify-between" : "justify-end",
            )}
          >
            {showModeTabs ? (
              <Tabs
                value={mode}
                onValueChange={(value) => {
                  if ((value === "manual" || (value === "agent" && agentSetup)) && mode !== value) {
                    switchCommunityOnboardingSetup(runtime, value)
                  }
                }}
              >
                <TabsList aria-label="Setup method" className="scrollbar-none">
                  {(["agent", "manual"] as const).map((value) => (
                    <TabsTrigger
                      key={value}
                      value={value}
                      data-testid={`onboarding-mode-${value}`}
                      disabled={value === "agent" && !agentSetup}
                    >
                      {value === "agent" ? "With agent" : "Manual"}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            ) : exploreMode ? (
              <span className="text-sm text-muted-foreground">Interactive preview</span>
            ) : null}
            {dismissible ? (
              <IconButton
                type="button"
                variant="ghost"
                size="icon"
                tooltip="Exit setup"
                className="size-11 text-foreground"
                onClick={() => {
                  setExploreMode(false)
                  setRemoteSetup(false)
                  skipCommunityOnboarding(runtime)
                }}
              >
                <X aria-hidden className="size-4" />
              </IconButton>
            ) : null}
          </header>
        ) : null}
        <div className="min-w-0 overflow-hidden rounded-xl">
          <StepSlide testId="onboarding-step-transition" step={stepKey} order={stepOrder}>
            <CommunityOnboardingSteps
              state={state}
              dismissible={dismissible}
              desktopNative={desktopNative}
              remoteSetup={remoteSetup}
              onToggleRemoteSetup={setRemoteSetup}
              onLimitReached={onLimitReached}
              exploreMode={exploreMode}
              onExploreDemo={() => setExploreMode(true)}
              onReturnToConnect={() => setExploreMode(false)}
            />
          </StepSlide>
        </div>
      </OnboardingSurface>
    </section>
  )
}
