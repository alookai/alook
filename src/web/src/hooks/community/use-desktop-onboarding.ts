"use client"

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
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
  bindDesktopOnboardingSetupTurnId,
  cancelDesktopOnboardingSetupTurn,
  DESKTOP_ONBOARDING_PROGRESS_MILESTONES_SEC,
  DESKTOP_ONBOARDING_SETUP_PROMPT,
  extractHealthyDesktopAgents,
  markDesktopOnboardingCompleted,
  registerDesktopOnboardingSetupTurn,
  resolveDesktopOnboardingConnectErrorCode,
  resolveDesktopOnboardingConnectProgress,
  resolveDesktopOnboardingConnectStage,
  trackDesktopOnboardingEvent,
  useDesktopOnboardingCompleted,
  type DesktopOnboardingAgent,
  type DesktopOnboardingViewState,
} from "@/lib/community/desktop-onboarding"
import {
  getAutoPairedMachineIdForAccount,
  getLocalDaemonStateSnapshot,
  subscribeLocalDaemonState,
} from "@/lib/community/desktop-local-daemon"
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

  const localDaemonState = useSyncExternalStore(
    subscribeLocalDaemonState,
    getLocalDaemonStateSnapshot,
    getLocalDaemonStateSnapshot,
  )
  const logoAutoPairedMachineId = getAutoPairedMachineIdForAccount(accountId, localDaemonState)
  const autoPairGuardBlocked = localDaemonState.autoPairGuardBlockedAccountId === accountId

  const {
    machinesQuery,
    allSettledEmpty,
    hasExistingAccountActivity,
  } = useOnboardingAccountEligibility({
    shouldInspect: !completed,
    keepMachinesEnabled: sessionStarted,
    machinesRefetchInterval: !completed && sessionStarted ? 2_000 : false,
    inspectSecondaryAllowed: !completed && !sessionStarted,
    ignoreMachineId: logoAutoPairedMachineId,
  })

  useEffect(() => {
    if (!completed && !sessionStarted && hasExistingAccountActivity) {
      markDesktopOnboardingCompleted(accountId)
    }
  }, [accountId, completed, hasExistingAccountActivity, sessionStarted])

  const logoAutoPairedOnlineMachine = logoAutoPairedMachineId
    ? (machinesQuery.machines.find(
      (machine) =>
        machine.id === logoAutoPairedMachineId
        && isPresenceOnline(machine.status),
    ) ?? null)
    : null
  const eligible =
    !completed
    && !autoPairGuardBlocked
    && allSettledEmpty
    && (!logoAutoPairedMachineId || Boolean(logoAutoPairedOnlineMachine))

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
    if (logoAutoPairedOnlineMachine) return logoAutoPairedOnlineMachine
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
  }, [acceptedPairing, activeSession, logoAutoPairedOnlineMachine, machinesQuery.machines, sessionActive])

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
    blockedByAutoPairGuard: autoPairGuardBlocked,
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
  const connectStartedAtRef = useRef<number | null>(null)
  const connectSuccessLoggedRef = useRef(false)
  const connectErrorLoggedRef = useRef<string | null>(null)
  const agentsLoggedRef = useRef<"ok" | "no_agents" | null>(null)

  useEffect(() => {
    if (sessionActive) {
      if (connectStartedAtRef.current === null) connectStartedAtRef.current = Date.now()
      return
    }
    connectStartedAtRef.current = null
    connectSuccessLoggedRef.current = false
    connectErrorLoggedRef.current = null
    agentsLoggedRef.current = null
  }, [sessionActive])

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
      || autoPairGuardBlocked
      || Boolean(logoAutoPairedMachineId)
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
    autoPairGuardBlocked,
    checkingRuntime,
    connectSilentError,
    connectTimedOut,
    connectedMachine,
    connecting,
    hadConnectedMachine,
    launchError,
    logoAutoPairedMachineId,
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

  const connectErrorCode = sessionActive && !connectedMachine
    ? resolveDesktopOnboardingConnectErrorCode({
      online: source.online,
      hadConnectedMachine,
      connecting,
      checkingRuntime,
      runtimeAvailable: runtimeCapability ? runtimeCapability.available : true,
      launchError,
      connectTimedOut,
      connectSilentError,
    })
    : null

  useEffect(() => {
    if (!sessionActive) return
    const elapsedMs = connectStartedAtRef.current !== null ? Math.max(0, Date.now() - connectStartedAtRef.current) : 0
    if (connectedMachine) {
      if (!connectSuccessLoggedRef.current) {
        connectSuccessLoggedRef.current = true
        connectErrorLoggedRef.current = null
        trackDesktopOnboardingEvent({ stage: "connect", outcome: "ok", durationMs: elapsedMs })
      }
      const nextAgentState = healthyAgents.length > 0 ? "ok" : "no_agents"
      if (agentsLoggedRef.current !== nextAgentState && !(agentsLoggedRef.current === "ok" && nextAgentState === "no_agents")) {
        agentsLoggedRef.current = nextAgentState
        trackDesktopOnboardingEvent({
          stage: "agents",
          outcome: nextAgentState === "ok" ? "ok" : "error",
          errorCode: nextAgentState === "no_agents" ? "no_agents" : undefined,
          value: healthyAgents.length,
        })
      }
      return
    }
    if (connectErrorCode && connectErrorLoggedRef.current !== connectErrorCode) {
      connectErrorLoggedRef.current = connectErrorCode
      trackDesktopOnboardingEvent({
        stage: "connect",
        outcome: connectErrorCode === "timeout" ? "timeout" : "error",
        errorCode: connectErrorCode,
        durationMs: elapsedMs,
      })
    }
  }, [connectErrorCode, connectedMachine, healthyAgents.length, sessionActive])

  const handleSkip = useCallback(() => {
    const elapsedMs = connectStartedAtRef.current !== null ? Math.max(0, Date.now() - connectStartedAtRef.current) : 0
    trackDesktopOnboardingEvent({
      stage: connectedMachine ? "agents" : "connect",
      outcome: "cancelled",
      target: connectedMachine ? (healthyAgents.length > 0 ? "pick_agent" : "no_agents") : (connectErrorCode ?? "connecting"),
      errorCode: "skipped",
      durationMs: elapsedMs,
    })
    markDesktopOnboardingCompleted(accountId)
    setSessionStarted(false)
    setHadConnectedMachine(false)
    setConnectSilentError(null)
    setConnectElapsedSec(0)
  }, [accountId, connectErrorCode, connectedMachine, healthyAgents.length])

  const handleRefresh = useCallback(() => {
    void machinesQuery.refetch()
  }, [machinesQuery])

  const handleRetry = useCallback(() => {
    if (retryingRuntimeRef.current || connectInFlightRef.current || connecting || !source.online) return
    connectStartedAtRef.current = Date.now()
    connectErrorLoggedRef.current = null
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
  }, [connecting, refetchRuntimeCapability, runConnect, runtimeCapability?.available, source.online, source.signal])

  const handlePickAgent = useCallback(
    async (agent: DesktopOnboardingAgent) => {
      if (!connectedMachine || startingAgentId) return
      setStartingAgentId(agent.id)
      setLaunchAgentError(null)
      const startedAtMs = Date.now()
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

        registerDesktopOnboardingSetupTurn(targetChannelId, agent.id, startedAtMs)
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
        bindDesktopOnboardingSetupTurnId(targetChannelId, res.turnId)
        trackDesktopOnboardingEvent({ stage: "setup_prompt", target: agent.id, outcome: "ok", durationMs: Math.max(0, Date.now() - startedAtMs) })
        settleOptimisticLiveTurn(targetChannelId, optimisticTurnId, res)
      } catch (err) {
        const elapsedMs = Math.max(0, Date.now() - startedAtMs)
        if (navigated && targetChannelId) {
          cancelDesktopOnboardingSetupTurn(targetChannelId)
          trackDesktopOnboardingEvent({ stage: "setup_prompt", target: agent.id, outcome: "error", errorCode: "send_failed", durationMs: elapsedMs })
          rollbackOptimisticSend(registry, targetChannelId, clientNonce, optimisticTurnId)
          toastApiError(err, "Failed to send setup prompt")
          return
        }
        trackDesktopOnboardingEvent({ stage: "setup_prompt", target: agent.id, outcome: "error", errorCode: "create_thread_failed", durationMs: elapsedMs })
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

  const isWaitingToConnect = sessionActive && !connectedMachine && !connectErrorCode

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
    const errorMessage = !source.online
      ? "You're offline. Check your connection and try again."
      : hadConnectedMachine && !connecting
        ? "Lost connection to this computer. Try again."
        : !checkingRuntime && runtimeCapability && !runtimeCapability.available
          ? (runtimeCapability.reason ?? "Alook's local runtime is unavailable on this computer. Try again.")
          : launchError
            ?? (connectTimedOut ? "Setup took too long. Try again." : connectSilentError)
    if (errorMessage) {
      return { kind: "error", message: errorMessage, retrying }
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
