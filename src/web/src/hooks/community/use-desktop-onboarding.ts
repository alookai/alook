"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { isPresenceOnline, requiresExplicitModel } from "@alook/shared"
import { useDesktopMachinePair } from "@/hooks/community/use-desktop-machine-pair"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useOnboardingAccountEligibility } from "@/hooks/community/use-onboarding-account-eligibility"
import { sendWorkTurnLocalFirst, type SendWorkTurnResult } from "@/hooks/community/use-work-local-win"
import { useCreateWorkThread } from "@/hooks/community/use-work-threads"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { hasOtherOpenDialogInDocument } from "@/lib/community/active-dialog"
import {
  DESKTOP_ONBOARDING_PROGRESS_MILESTONES_SEC,
  DESKTOP_ONBOARDING_SETUP_PROMPT,
  extractHealthyDesktopAgents,
  markDesktopOnboardingCompleted,
  resolveDesktopOnboardingConnectProgress,
  resolveDesktopOnboardingConnectStage,
  useDesktopOnboardingCompleted,
  type DesktopOnboardingAgent,
  type DesktopOnboardingViewState,
} from "@/lib/community/desktop-onboarding"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import { useCommunityHistoryRouter } from "@/lib/community/navigation/navigation"
import { refreshLocalBridgeStatus } from "@/lib/community/notifications/desktop-local-bridge"
import { useAcceptedMachinePairing, useUiHandlers } from "@/stores/community"
import { startOptimisticWorkLiveTurn } from "@/stores/community/work-stream"

export const DESKTOP_ONBOARDING_DIALOG_MARKER = "desktop-onboarding-dialog"
const DESKTOP_DIALOG_MARKERS = [DESKTOP_ONBOARDING_DIALOG_MARKER] as const

export function useDesktopOnboarding({
  accountId,
  hasActiveShellOverlay,
  rememberRuntimeDefaults,
  settleOptimisticLiveTurn,
  rollbackOptimisticSend,
}: {
  accountId: string
  hasActiveShellOverlay: boolean
  rememberRuntimeDefaults: (
    projectId: string | null,
    defaults: { runtime: string; model: string | null; effort: null },
  ) => void
  settleOptimisticLiveTurn: (
    channelId: string,
    optimisticTurnId: string,
    res: SendWorkTurnResult,
  ) => void
  rollbackOptimisticSend: (
    registry: CommunityDbRegistry | null,
    channelId: string,
    clientNonce: string | null,
    optimisticTurnId: string | null,
  ) => void
}) {
  const completed = useDesktopOnboardingCompleted(accountId)
  const [sessionStarted, setSessionStarted] = useState(false)
  const [pairSession, setPairSession] = useState<{
    signal: AbortSignal
    tokenId: string | null
  } | null>(null)
  const [startingAgentId, setStartingAgentId] = useState<string | null>(null)
  const [launchAgentError, setLaunchAgentError] = useState<string | null>(null)
  const [connectSilentError, setConnectSilentError] = useState<string | null>(null)
  const [hadConnectedMachine, setHadConnectedMachine] = useState(false)
  const [connectElapsedSec, setConnectElapsedSec] = useState(0)

  const queryClient = useQueryClient()
  const currentUser = useCurrentUser()
  const registry = useOptionalCommunityDbRegistry()
  const router = useCommunityHistoryRouter()
  const uiHandlers = useUiHandlers()
  const origin = useCommunityMutationOrigin()
  const acceptedPairing = useAcceptedMachinePairing()
  const createThread = useCreateWorkThread()

  const {
    machinesQuery,
    allSettledEmpty,
    hasExistingAccountActivity,
  } = useOnboardingAccountEligibility({
    shouldInspect: !completed,
    keepMachinesEnabled: sessionStarted,
    machinesRefetchInterval: !completed && sessionStarted ? 2_000 : false,
    inspectSecondaryAllowed: !completed && !sessionStarted,
  })

  useEffect(() => {
    if (!completed && !sessionStarted && hasExistingAccountActivity) {
      markDesktopOnboardingCompleted(accountId)
    }
  }, [accountId, completed, hasExistingAccountActivity, sessionStarted])

  const eligible = !completed && allSettledEmpty

  const canStartSession =
    eligible
    && !sessionStarted
    && !hasActiveShellOverlay
    && !hasOtherOpenDialogInDocument(DESKTOP_DIALOG_MARKERS)

  if (canStartSession) {
    setSessionStarted(true)
  }

  const sessionActive = !completed && (sessionStarted || canStartSession)
  const source = useCommunityViewSource("desktop-onboarding", sessionActive)
  const activeSession = pairSession?.signal === source.signal ? pairSession : null

  const connectedMachine = useMemo(() => {
    if (!sessionActive) return null
    if (activeSession?.tokenId && acceptedPairing?.tokenId === activeSession.tokenId) {
      return (
        machinesQuery.machines.find(
          (machine) =>
            machine.id === acceptedPairing.machineId
            && isPresenceOnline(machine.status),
        ) ?? null
      )
    }
    return (
      machinesQuery.machines.find((machine) => isPresenceOnline(machine.status)) ?? null
    )
  }, [acceptedPairing, activeSession, machinesQuery.machines, sessionActive])

  const connectedHostname = connectedMachine
    ? connectedMachine.hostname || connectedMachine.displayName || "This computer"
    : null

  if (sessionActive && connectedMachine) {
    if (!hadConnectedMachine) setHadConnectedMachine(true)
    if (connectSilentError) setConnectSilentError(null)
  } else if (!sessionActive && hadConnectedMachine) {
    setHadConnectedMachine(false)
  }

  const refreshedBridgeMachineRef = useRef<string | null>(null)
  useEffect(() => {
    if (!connectedMachine) return
    if (refreshedBridgeMachineRef.current === connectedMachine.id) return
    refreshedBridgeMachineRef.current = connectedMachine.id
    void refreshLocalBridgeStatus()
  }, [connectedMachine])

  const {
    runtimeCapability,
    checkingRuntime,
    fetchingRuntime,
    refetchRuntimeCapability,
    connecting,
    started,
    connectTimedOut,
    launchError,
    connect,
  } = useDesktopMachinePair({
    enabled: sessionActive,
    silent: true,
    mutationKey: ["community", "desktop-onboarding-connect"],
    origin,
    source,
    connectedHostname,
    successMessage: "Connected",
    errorFallback: "Couldn't finish setup. Try again.",
    toastErrorFallback: "Couldn't finish setup. Try again.",
  })

  const autoConnectSignalRef = useRef<AbortSignal | null>(null)
  const connectInFlightRef = useRef(false)
  const retryingRuntimeRef = useRef(false)
  const [retryingRuntime, setRetryingRuntime] = useState(false)

  const runConnect = useCallback(async (options?: { capabilityAvailable?: boolean }) => {
    const capabilityAvailable = options?.capabilityAvailable ?? Boolean(runtimeCapability?.available)
    if (
      connectInFlightRef.current
      || (!options?.capabilityAvailable && checkingRuntime)
      || !capabilityAvailable
      || connecting
      || Boolean(connectedMachine)
      || !source.online
    ) {
      return
    }
    connectInFlightRef.current = true
    setConnectSilentError(null)
    const currentSignal = source.signal
    setPairSession({ signal: currentSignal, tokenId: null })
    try {
      const launched = await connect(
        options?.capabilityAvailable ? { ignoreCapabilityCheck: true } : undefined,
      )
      if (currentSignal.aborted) return
      if (!launched) {
        setPairSession((current) => (current?.signal === currentSignal ? null : current))
        setConnectSilentError("Couldn't finish setup. Try again.")
        return
      }
      setPairSession((current) =>
        current?.signal === currentSignal
          ? { ...current, tokenId: launched.key }
          : current,
      )
    } finally {
      connectInFlightRef.current = false
    }
  }, [
    checkingRuntime,
    connect,
    connectedMachine,
    connecting,
    runtimeCapability?.available,
    source.online,
    source.signal,
  ])

  useEffect(() => {
    if (
      !sessionActive
      || !source.online
      || checkingRuntime
      || !runtimeCapability?.available
      || Boolean(connectedMachine)
      || connecting
      || started
      || Boolean(launchError)
      || Boolean(connectSilentError)
      || connectTimedOut
      || hadConnectedMachine
    ) {
      return
    }
    if (autoConnectSignalRef.current === source.signal || connectInFlightRef.current) return
    autoConnectSignalRef.current = source.signal
    void runConnect()
  }, [
    checkingRuntime,
    connectSilentError,
    connectTimedOut,
    connectedMachine,
    connecting,
    hadConnectedMachine,
    launchError,
    runConnect,
    runtimeCapability?.available,
    sessionActive,
    source.online,
    source.signal,
    started,
  ])

  const healthyAgents = useMemo(
    () => extractHealthyDesktopAgents(connectedMachine),
    [connectedMachine],
  )

  const handleSkip = useCallback(() => {
    markDesktopOnboardingCompleted(accountId)
    setSessionStarted(false)
    setHadConnectedMachine(false)
    setConnectSilentError(null)
    setConnectElapsedSec(0)
  }, [accountId])

  const handleRefresh = useCallback(() => {
    void machinesQuery.refetch()
  }, [machinesQuery])

  const handleRetry = useCallback(() => {
    if (retryingRuntimeRef.current || connectInFlightRef.current || connecting) return
    setConnectSilentError(null)
    setHadConnectedMachine(false)
    setConnectElapsedSec(0)
    const currentSignal = source.signal
    if (!runtimeCapability?.available) {
      retryingRuntimeRef.current = true
      setRetryingRuntime(true)
      autoConnectSignalRef.current = currentSignal
      void refetchRuntimeCapability()
        .then((fresh) => {
          if (currentSignal.aborted) return
          if (fresh?.available) {
            void runConnect({ capabilityAvailable: true })
            return
          }
          autoConnectSignalRef.current = null
        })
        .catch(() => {
          if (!currentSignal.aborted) {
            autoConnectSignalRef.current = null
          }
        })
        .finally(() => {
          retryingRuntimeRef.current = false
          setRetryingRuntime(false)
        })
      return
    }
    autoConnectSignalRef.current = currentSignal
    void runConnect()
  }, [connecting, refetchRuntimeCapability, runConnect, runtimeCapability?.available, source.signal])

  const handlePickAgent = useCallback(
    async (agent: DesktopOnboardingAgent) => {
      if (!connectedMachine || startingAgentId) return
      setStartingAgentId(agent.id)
      setLaunchAgentError(null)
      const model = requiresExplicitModel(agent.id) ? (agent.defaultModelId ?? null) : null
      let targetChannelId: string | null = null
      let clientNonce: string | null = null
      let optimisticTurnId: string | null = null
      let navigated = false

      try {
        const { thread } = await createThread.mutateAsync({
          projectId: null,
          machineId: connectedMachine.id,
          cwd: null,
          title: "Welcome to Alook",
          runtime: agent.id,
          model,
          effort: null,
        })
        targetChannelId = thread.channelId
        rememberRuntimeDefaults(null, {
          runtime: agent.id,
          model,
          effort: null,
        })

        clientNonce = crypto.randomUUID()
        optimisticTurnId = `opt-${clientNonce}`
        if (registry?.runtime) {
          acceptMessageIntent(
            registry.runtime,
            { kind: "dm", id: targetChannelId },
            {
              content: DESKTOP_ONBOARDING_SETUP_PROMPT,
              author: {
                id: currentUser.id,
                name: currentUser.name,
                avatar: currentUser.avatar ?? "",
              },
              nonce: clientNonce,
            },
          )
        }
        startOptimisticWorkLiveTurn(targetChannelId, optimisticTurnId, {
          sessionPhase: "reading",
          optimisticPending: true,
        })

        setLastWorkThreadId(targetChannelId)
        markDesktopOnboardingCompleted(accountId)
        setSessionStarted(false)
        setStartingAgentId(null)

        const href = workThreadHref(targetChannelId)
        navigated = true
        if (uiHandlers.replacePath) uiHandlers.replacePath(href)
        else router.replace(href)

        const res = await sendWorkTurnLocalFirst(
          queryClient,
          {
            channelId: targetChannelId,
            content: DESKTOP_ONBOARDING_SETUP_PROMPT,
            clientNonce,
            runtime: agent.id,
            model,
            effort: null,
          },
          currentUser.id,
        )
        settleOptimisticLiveTurn(targetChannelId, optimisticTurnId, res)
      } catch (err) {
        if (navigated && targetChannelId) {
          rollbackOptimisticSend(registry, targetChannelId, clientNonce, optimisticTurnId)
          toastApiError(err, "Failed to send setup prompt")
          return
        }
        setStartingAgentId(null)
        const message = getErrorMessage(err, "Couldn't start this agent. Try again.")
        setLaunchAgentError(message)
        toastApiError(err, "Couldn't start this agent")
      }
    },
    [
      accountId,
      connectedMachine,
      createThread,
      currentUser.avatar,
      currentUser.id,
      currentUser.name,
      queryClient,
      registry,
      rememberRuntimeDefaults,
      rollbackOptimisticSend,
      router,
      settleOptimisticLiveTurn,
      startingAgentId,
      uiHandlers,
    ],
  )

  const isWaitingToConnect =
    sessionActive
    && !connectedMachine
    && source.online
    && !(!checkingRuntime && runtimeCapability && !runtimeCapability.available)
    && !launchError
    && !connectSilentError
    && !connectTimedOut
    && !(hadConnectedMachine && !connecting)

  useEffect(() => {
    if (!isWaitingToConnect) return
    const timers = DESKTOP_ONBOARDING_PROGRESS_MILESTONES_SEC.map((sec) =>
      setTimeout(() => {
        setConnectElapsedSec(sec)
      }, sec * 1_000),
    )
    return () => {
      for (const timer of timers) clearTimeout(timer)
      setConnectElapsedSec(0)
    }
  }, [isWaitingToConnect])

  const viewState = useMemo<DesktopOnboardingViewState>(() => {
    if (connectedMachine) {
      if (healthyAgents.length > 0) {
        return {
          kind: "pick-agent",
          agents: healthyAgents,
          startingAgentId,
          error: launchAgentError,
        }
      }
      return {
        kind: "no-agents",
        refreshing: machinesQuery.isFetching,
      }
    }
    const retrying = connecting || fetchingRuntime || retryingRuntime
    if (!source.online) {
      return {
        kind: "error",
        message: "You're offline. Check your connection and try again.",
        retrying,
      }
    }
    if (hadConnectedMachine && !connecting) {
      return {
        kind: "error",
        message: "Lost connection to this computer. Try again.",
        retrying,
      }
    }
    if (!checkingRuntime && runtimeCapability && !runtimeCapability.available) {
      return {
        kind: "error",
        message:
          runtimeCapability.reason
          ?? "Node.js 22.12+ and npm 10+ are required to connect this computer.",
        retrying,
      }
    }
    if (launchError) {
      return {
        kind: "error",
        message: launchError,
        retrying,
      }
    }
    if (connectTimedOut) {
      return {
        kind: "error",
        message: "Setup took too long. Try again.",
        retrying,
      }
    }
    if (connectSilentError) {
      return {
        kind: "error",
        message: connectSilentError,
        retrying,
      }
    }
    const effectiveElapsedSec = isWaitingToConnect ? connectElapsedSec : 0
    return {
      kind: "connecting",
      progress: resolveDesktopOnboardingConnectProgress({
        checkingRuntime,
        started,
        elapsedSec: effectiveElapsedSec,
      }),
      stage: resolveDesktopOnboardingConnectStage(effectiveElapsedSec),
    }
  }, [
    checkingRuntime,
    connectElapsedSec,
    connectSilentError,
    connectTimedOut,
    connectedMachine,
    connecting,
    fetchingRuntime,
    hadConnectedMachine,
    healthyAgents,
    isWaitingToConnect,
    launchAgentError,
    launchError,
    machinesQuery.isFetching,
    retryingRuntime,
    runtimeCapability,
    source.online,
    started,
    startingAgentId,
  ])

  return {
    sessionActive,
    viewState,
    handlePickAgent,
    handleRefresh,
    handleRetry,
    handleSkip,
  }
}
