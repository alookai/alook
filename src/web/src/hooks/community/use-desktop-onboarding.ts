"use client"

import * as m from "#paraglide/messages"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { isPresenceOnline, requiresExplicitModel, RuntimeModelDiscoveryResultSchema } from "@alook/shared"
import { useCreateBot } from "@/hooks/community/use-bots"
import { useDesktopMachinePair } from "@/hooks/community/use-desktop-machine-pair"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useOnboardingAccountEligibility } from "@/hooks/community/use-onboarding-account-eligibility"
import { webSdk } from "@/lib/alook-sdk"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import { hasOtherOpenDialogInDocument } from "@/lib/community/active-dialog"
import {
  DESKTOP_ONBOARDING_PROGRESS_MILESTONES_SEC,
  DesktopOnboardingButlerError,
  extractFailedDetectedDesktopAgents,
  extractHealthyDesktopAgents,
  initializeDesktopOnboardingButler,
  markDesktopOnboardingCompleted,
  registerDesktopOnboardingSetupReply,
  resolveDesktopOnboardingConnectErrorCode,
  resolveDesktopOnboardingConnectProgress,
  resolveDesktopOnboardingConnectStage,
  trackDesktopOnboardingEvent,
  useDesktopOnboardingCompleted,
  type DesktopOnboardingAgent,
  type DesktopOnboardingButlerCheckpoint,
  type DesktopOnboardingViewState,
} from "@/lib/community/desktop-onboarding"
import {
  getAutoPairedMachineIdForAccount,
  getLocalDaemonStateSnapshot,
  subscribeLocalDaemonState,
} from "@/lib/community/desktop-local-daemon"
import {
  preloadCanonicalMessageSignContext,
  resolveCanonicalDmSignSpec,
  resolveCanonicalMessageSignSpec,
} from "@/lib/community/messages/owner-message-sign-context"
import { dmHref } from "@/lib/community/navigation/community-route"
import { useCommunityHistoryRouter } from "@/lib/community/navigation/navigation"
import {
  isLocalBridgeReprobeUnsupported,
  refreshLocalBridgeStatus,
  reprobeLocalBridgeRuntimes,
} from "@/lib/community/notifications/desktop-local-bridge"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { communityKeys } from "@/lib/query-keys"
import { useAcceptedMachinePairing, useUiHandlers } from "@/stores/community"

export const DESKTOP_ONBOARDING_DIALOG_MARKER = "desktop-onboarding-dialog"
const DESKTOP_DIALOG_MARKERS = [DESKTOP_ONBOARDING_DIALOG_MARKER] as const
const EXPLICIT_MODEL_DISCOVERY_TIMEOUT_MS = 15_000

async function discoverExplicitDefaultModel(
  machineId: string,
  runtimeId: string,
  signal: AbortSignal,
  refresh: boolean,
): Promise<string | null> {
  const controller = new AbortController()
  let resolveCancelled!: (value: null) => void
  const cancelled = new Promise<null>((resolve) => {
    resolveCancelled = resolve
  })
  const cancel = () => {
    controller.abort()
    resolveCancelled(null)
  }
  signal.addEventListener("abort", cancel, { once: true })
  const timer = setTimeout(cancel, EXPLICIT_MODEL_DISCOVERY_TIMEOUT_MS)
  try {
    const requestId = crypto.randomUUID()
    const pending = webSdk.machines.discoverModels(
      machineId,
      { requestId, runtimeId, refresh, wait: true },
      { signal: controller.signal },
    )
    void pending.catch(() => undefined)
    const res = await Promise.race([pending, cancelled])
    if (
      signal.aborted
      || controller.signal.aborted
      || !res
      || res.requestId !== requestId
      || res.machineId !== machineId
      || res.backendId !== runtimeId
    ) return null
    const parsed = RuntimeModelDiscoveryResultSchema.safeParse(res.result)
    if (!parsed.success || parsed.data.status !== "complete") return null
    const { catalog } = parsed.data
    return catalog?.defaultModelId?.trim() || catalog?.models[0]?.id?.trim() || null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", cancel)
  }
}

export function useDesktopOnboarding({
  accountId,
  hasActiveShellOverlay,
}: {
  accountId: string
  hasActiveShellOverlay: boolean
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
  const router = useCommunityHistoryRouter()
  const uiHandlers = useUiHandlers()
  const origin = useCommunityMutationOrigin()
  const acceptedPairing = useAcceptedMachinePairing()
  const createBot = useCreateBot()
  const butlerCheckpointRef = useRef<{
    key: string
    checkpoint: DesktopOnboardingButlerCheckpoint
  } | null>(null)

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
    ? connectedMachine.hostname
      || connectedMachine.displayName
      || m.community_onboarding_desktop_this_computer()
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
    successMessage: m.community_bots_trigger_connected(),
    errorFallback: m.community_onboarding_desktop_setup_error(),
  })

  const autoConnectSignalRef = useRef<AbortSignal | null>(null)
  const connectInFlightRef = useRef(false)
  const retryingRuntimeRef = useRef(false)
  const refreshInFlightRef = useRef(false)
  const pickInFlightRef = useRef(false)
  const failedDiscoveryKeysRef = useRef<Set<string>>(new Set())
  const [retryingRuntime, setRetryingRuntime] = useState(false)
  const [refreshingRuntimes, setRefreshingRuntimes] = useState(false)
  const [refreshFeedbackScope, setRefreshFeedbackScope] = useState<string | null>(null)
  const [reprobeUnsupported, setReprobeUnsupported] = useState(() =>
    isLocalBridgeReprobeUnsupported(),
  )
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
    butlerCheckpointRef.current = null
    failedDiscoveryKeysRef.current.clear()
  }, [accountId, sessionActive])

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
        setConnectSilentError(m.community_onboarding_desktop_setup_error())
        return
      }
      setPairSession((current) =>
        current?.signal === currentSignal
          ? { ...current, tokenId: launched.key }
          : current,
      )
    } catch (err) {
      if (currentSignal.aborted) return
      setPairSession((current) => (current?.signal === currentSignal ? null : current))
      setConnectSilentError(getErrorMessage(err, m.community_onboarding_desktop_setup_error()))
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
  const detectedFailedAgents = useMemo(
    () => extractFailedDetectedDesktopAgents(connectedMachine),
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
    setRefreshFeedbackScope(null)
  }, [accountId, connectErrorCode, connectedMachine, healthyAgents.length])

  const handleRefresh = useCallback(() => {
    if (refreshInFlightRef.current) return
    refreshInFlightRef.current = true
    setRefreshingRuntimes(true)
    setRefreshFeedbackScope(null)
    const currentSignal = source.signal
    const targetMachineId = connectedMachine?.id ?? null
    const scopeKey = targetMachineId ? `${accountId}:${targetMachineId}` : null
    const online = source.online

    void (async () => {
      try {
        if (targetMachineId && online) {
          const reprobe = await reprobeLocalBridgeRuntimes(targetMachineId).catch(() => null)
          if (currentSignal.aborted) return
          if (reprobe?.unsupported) {
            setReprobeUnsupported(true)
          }
        }
        const refetched = await machinesQuery.refetch()
        if (currentSignal.aborted) return
        const latestMachines = refetched?.data?.machines ?? machinesQuery.machines
        const refreshedMachine = targetMachineId
          ? latestMachines.find((machine) => machine.id === targetMachineId) ?? null
          : latestMachines.find((machine) => isPresenceOnline(machine.status)) ?? null
        if (scopeKey && extractHealthyDesktopAgents(refreshedMachine).length === 0) {
          setRefreshFeedbackScope(scopeKey)
        }
      } catch {
        // Keep refresh fail-open; machinesQuery retains its previous snapshot.
      } finally {
        refreshInFlightRef.current = false
        setRefreshingRuntimes(false)
      }
    })()
  }, [accountId, connectedMachine?.id, machinesQuery, source.online, source.signal])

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
      if (!connectedMachine || pickInFlightRef.current) return
      pickInFlightRef.current = true
      setStartingAgentId(agent.id)
      setLaunchAgentError(null)
      const startedAtMs = Date.now()
      const currentSignal = source.signal
      let model = requiresExplicitModel(agent.id) ? (agent.defaultModelId?.trim() || null) : null
      const checkpointKey = `${accountId}:${connectedMachine.id}:${agent.id}`
      const initialCheckpoint =
        butlerCheckpointRef.current?.key === checkpointKey
          ? butlerCheckpointRef.current.checkpoint
          : {}

      try {
        if (requiresExplicitModel(agent.id) && !model && !initialCheckpoint.botId) {
          const refresh = failedDiscoveryKeysRef.current.has(checkpointKey)
          model = await discoverExplicitDefaultModel(
            connectedMachine.id,
            agent.id,
            currentSignal,
            refresh,
          )
          if (currentSignal.aborted) return
          if (!model) {
            failedDiscoveryKeysRef.current.add(checkpointKey)
            trackDesktopOnboardingEvent({
              stage: "setup_prompt",
              target: agent.id,
              outcome: "error",
              errorCode: "model_discovery_failed",
              durationMs: Math.max(0, Date.now() - startedAtMs),
            })
            setLaunchAgentError(m.community_onboarding_desktop_model_load_error())
            return
          }
          failedDiscoveryKeysRef.current.delete(checkpointKey)
        }

        let butlerBotId = initialCheckpoint.botId
        const result = await initializeDesktopOnboardingButler({
          machineId: connectedMachine.id,
          runtime: agent.id,
          model,
          checkpoint: initialCheckpoint,
          onCheckpoint: (next) => {
            butlerBotId = next.botId ?? butlerBotId
            butlerCheckpointRef.current = { key: checkpointKey, checkpoint: next }
          },
          createBot: (input) => createBot.mutateAsync(input),
          openDm: async (botId) => {
            const createdDm = await webSdk.channels.create<{ conversation?: { id?: string } }>(
              { type: "dm", userId: botId },
              { signal: currentSignal },
            )
            return createdDm.conversation?.id ?? null
          },
          sendWake: async (dmChannelId, payload) => {
            await preloadCanonicalMessageSignContext(origin.registry)
            const signSpec =
              resolveCanonicalMessageSignSpec(origin.registry, dmChannelId, accountId)
              ?? resolveCanonicalDmSignSpec(origin.registry, accountId, butlerBotId)
            return webSdk.messages.send(
              dmChannelId,
              payload,
              withOwnerSign({ signal: currentSignal }, signSpec),
            )
          },
          isAborted: () => currentSignal.aborted,
        })
        if (!result || currentSignal.aborted) return

        butlerCheckpointRef.current = null
        failedDiscoveryKeysRef.current.clear()
        void queryClient
          .invalidateQueries({ queryKey: communityKeys.dms(), exact: true })
          .catch(() => undefined)
        markDesktopOnboardingCompleted(accountId)
        setSessionStarted(false)
        trackDesktopOnboardingEvent({
          stage: "setup_prompt",
          target: agent.id,
          outcome: "ok",
          durationMs: Math.max(0, Date.now() - startedAtMs),
        })
        registerDesktopOnboardingSetupReply({
          dmChannelId: result.dmChannelId,
          botId: result.botId,
          runtime: agent.id,
          promptMessageId: result.promptMessageId,
          promptMessageSeq: result.promptMessageSeq,
        })

        const href = dmHref(result.dmChannelId)
        if (uiHandlers.replacePath) uiHandlers.replacePath(href)
        else router.replace(href)
      } catch (err) {
        if (currentSignal.aborted) return
        const elapsedMs = Math.max(0, Date.now() - startedAtMs)
        const cause = err instanceof DesktopOnboardingButlerError ? err.causeError : err
        const errorCode =
          err instanceof DesktopOnboardingButlerError
            ? err.step === "create_bot"
              ? "create_bot_failed"
              : err.step === "open_dm"
                ? "open_dm_failed"
                : "send_failed"
            : "create_bot_failed"
        trackDesktopOnboardingEvent({
          stage: "setup_prompt",
          target: agent.id,
          outcome: "error",
          errorCode,
          durationMs: elapsedMs,
        })
        const message = getErrorMessage(cause, m.community_onboarding_desktop_start_agent_retry())
        setLaunchAgentError(message)
        toastApiError(cause, m.community_onboarding_desktop_start_agent_error())
      } finally {
        pickInFlightRef.current = false
        setStartingAgentId(null)
      }
    },
    [
      accountId,
      connectedMachine,
      createBot,
      origin.registry,
      queryClient,
      router,
      source.signal,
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
      const noAgentsScopeKey = `${accountId}:${connectedMachine.id}`
      const refreshing = refreshingRuntimes || machinesQuery.isFetching
      const refreshFeedback =
        !refreshing && refreshFeedbackScope === noAgentsScopeKey ? "none-found" : null
      return {
        kind: "no-agents",
        refreshing,
        detectedFailedAgents,
        refreshFeedback,
        reprobeUnsupported,
      }
    }
    const retrying = connecting || fetchingRuntime || retryingRuntime
    const errorMessage = !source.online
      ? m.community_onboarding_desktop_err_offline()
      : hadConnectedMachine && !connecting
        ? m.community_onboarding_desktop_err_connection_lost()
        : !checkingRuntime && runtimeCapability && !runtimeCapability.available
          ? (runtimeCapability.reason ?? m.community_onboarding_desktop_err_auto_unavailable())
          : launchError
            ?? (connectTimedOut ? m.community_onboarding_desktop_err_timeout() : connectSilentError)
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
    accountId,
    checkingRuntime,
    connectElapsedSec,
    connectSilentError,
    connectTimedOut,
    connectedMachine,
    connecting,
    detectedFailedAgents,
    fetchingRuntime,
    hadConnectedMachine,
    healthyAgents,
    isWaitingToConnect,
    launchAgentError,
    launchError,
    machinesQuery.isFetching,
    refreshFeedbackScope,
    refreshingRuntimes,
    reprobeUnsupported,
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
