"use client"
import * as msg from "#paraglide/messages"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { isDesktop, isPresenceOnline, isTauri } from "@alook/shared"
import { recordClientErrorBreadcrumb } from "@alook/shared/client-errors/collector"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { webSdk } from "@/lib/alook-sdk"
import { isApiErrorCode } from "@/lib/errors"
import type { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import type { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useMachines } from "@/hooks/community/use-machines"
import {
  beginLocalMachineReconnect,
  cleanupDeletedLocalMachine,
  discoverLocalDaemonMachines,
  fetchDaemonRuntimeCapability,
  findLocalMachineForAccount,
  getLocalDaemonStateSnapshot,
  isDesktopLocalDaemonSupported,
  isLocalMachineReconnecting,
  LOCAL_RECONNECT_SETTLE_MS,
  markLocalMachineOnline,
  pairLocalDaemon,
  recordAutoPairedLocalMachine,
  recordAutoPairGuardBlocked,
  startLocalDaemon,
  subscribeLocalDaemonState,
  type LocalDaemonStateSnapshot,
} from "@/lib/community/desktop-local-daemon"
import {
  buildDesktopBootRetryTelemetryState,
  buildDesktopRuntimeBootState,
  confirmLocalMachineDeletedOnPrimary,
  formatDesktopBootRetryMessage,
  isBridgeVerifiedForMachine,
  isBrowserOffline,
  isEarlyBridgePassThroughInstallSource,
  isExternalBridgeInstallSource,
  isTerminalPassThroughStage,
  LOCAL_BRIDGE_VERIFY_RETRY_DELAYS_MS,
  LOCAL_BUSY_RECHECK_DELAY_MS,
  LOCAL_BUSY_RECHECK_MAX_ATTEMPTS,
  makeGenericBootErrorStage,
  makeInitialLocalBootStage,
  makeOfflineBootErrorStage,
  maybeBootstrapConnectedMainDaemon,
  normalizeDesktopBootProbeReason,
  pickBestOwnedLocalMachine,
  runBridgeVerifyRecheck,
  runUnifiedCmtAutoPair,
  waitForAbortableDelay,
  withBootTimeout,
  type DesktopBootBlockingState,
  type DesktopBootStallStage,
  type DesktopRuntimeBootStateProjection,
  type LocalBootStage,
} from "@/lib/community/desktop-local-daemon-lifecycle"
import {
  DESKTOP_RUNTIME_BOOT_CHECK_REVEAL_MS,
  DESKTOP_RUNTIME_BOOT_STARTING_TICK_MS,
  getDesktopRuntimeBootSnapshot,
  getLastDesktopBootIpcFailureReason,
  getLastDesktopNativeBootBlockingState,
  isDesktopRuntimeBootShellIncompatible,
  reloadIfNewerDocumentAvailable,
  reportDesktopBootClientError,
  reportDesktopBootTiming,
  reportExternalBridgeReused,
  retryDesktopRuntimeBootNative,
  subscribeDesktopRuntimeBoot,
} from "@/lib/community/desktop-runtime-boot"
import {
  getSyncedDesktopAccountSnapshot,
  isDesktopAccountSyncOutdated,
  refreshLocalBridgeStatus,
  syncDesktopActiveAccount,
} from "@/lib/community/notifications/desktop-local-bridge"
import { communityKeys } from "@/lib/query-keys"

/**
 * Must remain strictly greater than Rust's `DAEMON_PAIR_TIMEOUT` (60s in
 * `src/desktop/src-tauri/src/daemon_commands.rs`) so native command timeouts
 * settle cleanly before Web aborts a cold-boot pairing attempt.
 */
export const LOCAL_BOOT_STEP_TIMEOUT_MS = 75_000

export type LocalReconnectOutcome =
  | { status: "started" }
  | { status: "already_in_progress" }
  | { status: "not_local" }
  | { status: "limit_reached" }
  | { status: "fallback"; reason?: string }

export type DesktopRuntimeBootState = DesktopRuntimeBootStateProjection

export function useLocalDaemonState(): LocalDaemonStateSnapshot {
  return useSyncExternalStore(
    subscribeLocalDaemonState,
    getLocalDaemonStateSnapshot,
    getLocalDaemonStateSnapshot,
  )
}

/**
 * Single unified Desktop runtime & local connector coordinator hook:
 * - Drives Logo-screen runtime readiness (native pre-warm Channel + fast Bridge v1 check +
 *   stopped local start with cold-boot deleted-machine cleanup + silent first-login `cmt_`
 *   auto-pair with bounded timeout & Retry).
 * - Handles active account sync and online recovery from offline/native boot errors without
 *   mid-session auto-restart fighting manual Stop.
 */
export function useDesktopRuntimeBoot({
  accountId,
  onlineAccount = true,
  localStepTimeoutMs = LOCAL_BOOT_STEP_TIMEOUT_MS,
  busyRecheckDelayMs = LOCAL_BUSY_RECHECK_DELAY_MS,
  bridgeVerifyRecheckDelaysMs = LOCAL_BRIDGE_VERIFY_RETRY_DELAYS_MS,
}: {
  accountId: string
  onlineAccount?: boolean
  localStepTimeoutMs?: number
  busyRecheckDelayMs?: number
  bridgeVerifyRecheckDelaysMs?: readonly number[]
}): DesktopRuntimeBootState {
  const desktop = isTauri() && isDesktop()
  const queryClient = useQueryClient()
  const nativeSnapshot = useSyncExternalStore(
    desktop ? subscribeDesktopRuntimeBoot : () => () => {},
    getDesktopRuntimeBootSnapshot,
    getDesktopRuntimeBootSnapshot,
  )

  const { machines } = useMachines({ enabled: desktop })

  const [stageState, setStageState] = useState<{
    accountId: string
    stage: LocalBootStage
    blocking: DesktopBootBlockingState | null
  }>(() => ({ accountId, stage: makeInitialLocalBootStage(desktop), blocking: null }))
  const [revealedCheckKey, setRevealedCheckKey] = useState<string | null>(null)
  const [startingTickNowMs, setStartingTickNowMs] = useState(0)
  const [retryNonce, setRetryNonce] = useState(0)

  const localStage: LocalBootStage =
    stageState.accountId === accountId ? stageState.stage : makeInitialLocalBootStage(desktop)
  const localBlocking = stageState.accountId === accountId ? stageState.blocking : null

  const checkKey = `${accountId}:${retryNonce}`
  const latestRef = useRef({
    checkKey,
    onlineAccount,
    localOfflineError: localStage.kind === "error" && localStage.offline,
    localDiscoveryUnknown: localStage.kind === "discovery_unknown",
  })
  const autoPairAttemptedRef = useRef(new Set<string>())
  const externalReusedReportedRef = useRef(new Set<string>())
  const terminalLatchRef = useRef<string | null>(null)
  const activeOpRunRef = useRef<{ accountId: string; retryNonce: number; controller: AbortController; inFlight: boolean } | null>(null)
  const nativeReady = nativeSnapshot.phase === "ready"
  const accountSyncRef = useRef<{ accountId: string | null; promise: Promise<boolean> }>({
    accountId: null,
    promise: Promise.resolve(true),
  })

  const ensureAccountSynced = useCallback(async (targetAccountId: string): Promise<boolean> => {
    if (accountSyncRef.current.accountId === targetAccountId) {
      return accountSyncRef.current.promise
    }
    const syncPromise = Promise.resolve(syncDesktopActiveAccount(targetAccountId))
      .then(() => true)
      .catch(() => {
        if (accountSyncRef.current.accountId === targetAccountId) {
          accountSyncRef.current = { accountId: null, promise: Promise.resolve(false) }
        }
        return false
      })
    accountSyncRef.current = { accountId: targetAccountId, promise: syncPromise }
    return syncPromise
  }, [])

  const setLocalStageForAccount = useCallback(
    (stage: LocalBootStage, blocking?: DesktopBootBlockingState) => {
      const label = stage.kind === "pending" ? stage.step : stage.kind
      recordClientErrorBreadcrumb(`boot:${label}`)
      const nextBlocking =
        stage.kind === "error" || stage.kind === "discovery_unknown" ? (blocking ?? null) : null
      setStageState({ accountId, stage, blocking: nextBlocking })
    },
    [accountId],
  )

  // Reveal "Preparing Alook…" only if checking lasts >= 220ms (zero flash on <= 500ms fast path).
  const isCheckingPhase =
    desktop
    && localStage.kind === "pending"
    && localStage.step === "checking"
    && (nativeSnapshot.phase === "checking" || nativeSnapshot.phase === "ready")
  const checkingRevealed = isCheckingPhase && revealedCheckKey === checkKey

  useEffect(() => {
    if (!isCheckingPhase) return
    const timer = setTimeout(() => {
      setRevealedCheckKey(checkKey)
    }, DESKTOP_RUNTIME_BOOT_CHECK_REVEAL_MS)
    return () => clearTimeout(timer)
  }, [checkKey, isCheckingPhase])

  const startingStartedAtMs =
    desktop
    && nativeSnapshot.phase === "ready"
    && localStage.kind === "pending"
    && localStage.step === "starting"
      ? localStage.startedAtMs
      : null

  useEffect(() => {
    if (startingStartedAtMs === null) return
    const timer = setInterval(() => {
      setStartingTickNowMs(Date.now())
    }, DESKTOP_RUNTIME_BOOT_STARTING_TICK_MS)
    return () => clearInterval(timer)
  }, [startingStartedAtMs])

  const startingElapsedMs =
    startingStartedAtMs === null ? 0 : Math.max(0, startingTickNowMs - startingStartedAtMs)

  useEffect(() => {
    if (!desktop || !accountId) {
      terminalLatchRef.current = null
    }
    return () => {
      activeOpRunRef.current?.controller.abort()
      activeOpRunRef.current = null
      terminalLatchRef.current = null
    }
  }, [accountId, desktop, retryNonce])

  useEffect(() => {
    if (!desktop || !accountId) return
    const latchKey = `${accountId}:${retryNonce}`
    if (terminalLatchRef.current === latchKey) return
    const cur = activeOpRunRef.current
    if (cur?.inFlight && cur.accountId === accountId && cur.retryNonce === retryNonce) return

    let effectDisposed = false
    let stepTimedOut = false
    const stepController = new AbortController()
    const runToken = { accountId, retryNonce, controller: stepController, inFlight: false }
    activeOpRunRef.current = runToken
    const isAbortedByLifecycle = () => (effectDisposed && !runToken.inFlight) || (stepController.signal.aborted && !stepTimedOut)
    const isStepCancelled = () => isAbortedByLifecycle() || stepTimedOut
    const cancelOnTimeout = () => {
      stepTimedOut = true
      stepController.abort()
    }
    const commitStage = (stage: LocalBootStage, blocking?: DesktopBootBlockingState) => {
      if (isAbortedByLifecycle()) return
      if (isTerminalPassThroughStage(stage)) {
        terminalLatchRef.current = latchKey
      }
      setLocalStageForAccount(stage, blocking)
      if (stage.kind === "connected") maybeBootstrapConnectedMainDaemon(accountId)
    }
    const reportExternalReuseOnce = (machineId: string, durationMs: number) => {
      const key = `${accountId}:${machineId}`
      if (externalReusedReportedRef.current.has(key)) return
      externalReusedReportedRef.current.add(key)
      reportExternalBridgeReused(durationMs)
    }
    const commitOfflineBootError = (stallStage: DesktopBootStallStage) => {
      commitStage(makeOfflineBootErrorStage(), { probeReason: "offline", stallStage })
    }
    const commitDiscoveryUnknown = (
      reason: string,
      stallStage: DesktopBootStallStage,
      extraState?: { recoveryAttempt?: number; elapsedMs?: number },
    ) => {
      const probeReason = normalizeDesktopBootProbeReason(reason)
      if (!isBrowserOffline()) {
        reportDesktopBootClientError(`Desktop local discovery unknown (${probeReason})`, {
          kind: "native_boot_failed",
          code: "discovery_unknown",
          state: { probeReason, stallStage, ...extraState },
        })
      }
      commitStage({ kind: "discovery_unknown", reason }, { probeReason, stallStage })
    }
    const commitSilentGenericBootError = (
      reason: string,
      message: string,
      stallStage: DesktopBootStallStage,
      options?: { checkOffline?: boolean; code?: string; endpoint?: string },
    ) => {
      if (options?.checkOffline && isBrowserOffline()) {
        commitOfflineBootError(stallStage)
        return
      }
      reportDesktopBootClientError(message, {
        kind: "native_boot_failed",
        code: options?.code ?? reason,
        ...(options?.endpoint ? { state: { endpoint: options.endpoint } } : {}),
      })
      commitStage(makeGenericBootErrorStage(reason), {
        probeReason: normalizeDesktopBootProbeReason(reason),
        stallStage,
      })
    }

    const run = async () => {
      try {
        const checkStartedAt = Date.now()
        const synced = await ensureAccountSynced(accountId)
        if (isStepCancelled()) return
        if (isDesktopRuntimeBootShellIncompatible() || isDesktopAccountSyncOutdated()) {
          commitStage({ kind: "incompatible_shell" })
          void discoverLocalDaemonMachines()
          return
        }
        if (!synced) {
          if (nativeReady) {
            commitSilentGenericBootError(
              "account_sync_failed",
              "Desktop account sync failed (account_sync_failed)",
              "account_sync",
              { checkOffline: true },
            )
          }
          return
        }
        if (!nativeReady) {
          const earlyBridge = await refreshLocalBridgeStatus().catch(() => null)
          if (isStepCancelled()) return
          if (isBridgeVerifiedForMachine(earlyBridge, accountId) && isEarlyBridgePassThroughInstallSource(earlyBridge.installSource)) {
            reportExternalReuseOnce(earlyBridge.machineId, Date.now() - checkStartedAt)
            commitStage({ kind: "connected", machineId: earlyBridge.machineId })
            void discoverLocalDaemonMachines()
          }
          return
        }

        // 1. Inspect local Bridge v1 & local daemon discovery in parallel.
        const [bridge, discovery] = await Promise.all([
          refreshLocalBridgeStatus().catch(() => null),
          discoverLocalDaemonMachines(),
        ])
        if (isAbortedByLifecycle()) return

        // Fast check: verified Bridge v1 for active account.
        if (
          isBridgeVerifiedForMachine(bridge, accountId)
          && (discovery.status === "known" || discovery.reason === "incompatible_shell")
        ) {
          if (isExternalBridgeInstallSource(bridge.installSource)) {
            reportExternalReuseOnce(bridge.machineId, Date.now() - checkStartedAt)
          }
          if (autoPairAttemptedRef.current.has(accountId)) {
            recordAutoPairedLocalMachine(accountId, bridge.machineId)
            void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
          }
          commitStage({ kind: "connected", machineId: bridge.machineId })
          return
        }

        if (discovery.status === "unknown") {
          if (
            discovery.reason === "incompatible_shell"
            || isDesktopRuntimeBootShellIncompatible()
          ) {
            commitStage({ kind: "incompatible_shell" })
            return
          }
          if (isBrowserOffline()) {
            commitOfflineBootError("local_discovery")
          } else {
            commitDiscoveryUnknown(discovery.reason, "local_discovery")
          }
          return
        }
        let knownMachines = discovery.machines
        let candidate = pickBestOwnedLocalMachine(knownMachines, accountId)
        let triedSiblingPass = false
        let bridgeVerifyAttempts = 0
        let busyRecheckAttempts = 0
        let busyRecheckStartedAt: number | null = null
        const verifyBridge = (
          expectedMachineId: string,
          stallStage: DesktopBootStallStage,
          rediscoverOnRetry: boolean,
        ) => runBridgeVerifyRecheck({
          accountId,
          expectedMachineId,
          stallStage,
          retryDelaysMs: bridgeVerifyRecheckDelaysMs,
          ...(rediscoverOnRetry ? { initialAttempts: bridgeVerifyAttempts } : {}),
          rediscoverOnRetry,
          signal: stepController.signal,
          isCancelled: isStepCancelled,
          isShellIncompatible: isDesktopRuntimeBootShellIncompatible,
          commitStage,
          commitOfflineBootError,
          commitDiscoveryUnknown,
        })

        while (candidate) {
          const owned = candidate
          if (autoPairAttemptedRef.current.has(accountId)) {
            recordAutoPairedLocalMachine(accountId, owned.machineId)
            void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
          }
          if (!owned.hasLaunchRecord) {
            commitStage({
              kind: "reconnect_required",
              machineId: owned.machineId,
              reason: "missing_launch_record",
            })
            return
          }
          if (owned.running) {
            const res = await verifyBridge(owned.machineId, "bridge_verify", true)
            if (res === "done") return
            bridgeVerifyAttempts = res.nextAttempts
            knownMachines = res.machines
            candidate = pickBestOwnedLocalMachine(knownMachines, accountId)
            continue
          }
          if (owned.busy) {
            busyRecheckStartedAt ??= Date.now()
            if (busyRecheckAttempts < LOCAL_BUSY_RECHECK_MAX_ATTEMPTS) {
              busyRecheckAttempts += 1
              const waited = await waitForAbortableDelay(busyRecheckDelayMs, stepController.signal)
              if (!waited || isStepCancelled()) return
              const [recheckedBridge, rediscovery] = await Promise.all([
                refreshLocalBridgeStatus().catch(() => null),
                discoverLocalDaemonMachines(),
              ])
              if (isStepCancelled()) return
              if (isBridgeVerifiedForMachine(recheckedBridge, accountId)) {
                if (isExternalBridgeInstallSource(recheckedBridge.installSource)) {
                  reportExternalReuseOnce(recheckedBridge.machineId, Date.now() - checkStartedAt)
                }
                if (autoPairAttemptedRef.current.has(accountId)) {
                  recordAutoPairedLocalMachine(accountId, recheckedBridge.machineId)
                  void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
                }
                commitStage({ kind: "connected", machineId: recheckedBridge.machineId })
                return
              }
              if (rediscovery.status === "unknown") {
                if (
                  rediscovery.reason === "incompatible_shell"
                  || isDesktopRuntimeBootShellIncompatible()
                ) {
                  commitStage({ kind: "incompatible_shell" })
                  return
                }
                if (isBrowserOffline()) {
                  commitOfflineBootError("busy_recheck")
                } else {
                  commitDiscoveryUnknown(rediscovery.reason, "busy_recheck")
                }
                return
              }
              knownMachines = rediscovery.machines
              candidate = pickBestOwnedLocalMachine(knownMachines, accountId)
              continue
            }
            const busyReason = owned.busyReason ?? null
            const elapsedMs = Math.min(86_400_000, Math.max(0, Math.round(Date.now() - busyRecheckStartedAt)))
            reportDesktopBootClientError(
              busyReason
                ? `Desktop local daemon busy (machine_busy:${busyReason})`
                : "Desktop local daemon busy (machine_busy)",
              {
                kind: "native_boot_failed",
                code: "machine_busy",
                state: {
                  ...(busyReason ? { probeReason: busyReason } : {}),
                  recoveryAttempt: busyRecheckAttempts,
                  elapsedMs,
                },
              },
            )
            commitStage(makeGenericBootErrorStage("machine_busy"), {
              probeReason: busyReason ?? "machine_busy",
              stallStage: "busy_recheck",
            })
            return
          }
          const syncedSnapshot = getSyncedDesktopAccountSnapshot()
          if (!syncedSnapshot || syncedSnapshot.userId !== accountId) {
            commitSilentGenericBootError(
              "account_sync_mismatch",
              "Desktop account snapshot mismatch (account_sync_mismatch)",
              "account_sync",
              { checkOffline: true },
            )
            return
          }

          // Cold-boot / post-401 deleted-machine cleanup: confirm deletion ONLY via primary-D1
          // `GET /api/community/machines/:id` returning 404 machine-not-found (bound to accountId + bounded timeout).
          let cleanedDeletedOwned = false
          if (latestRef.current.onlineAccount && !isBrowserOffline()) {
            let primaryStatus: "deleted" | "keep" | "aborted"
            try {
              primaryStatus = await withBootTimeout(
                confirmLocalMachineDeletedOnPrimary(owned.machineId, accountId, stepController.signal),
                localStepTimeoutMs,
                cancelOnTimeout,
              )
            } catch {
              if (isAbortedByLifecycle()) return
              commitDiscoveryUnknown("primary_verify_timeout", "primary_verify")
              return
            }
            if (isAbortedByLifecycle()) return
            if (primaryStatus === "aborted") {
              commitDiscoveryUnknown("primary_verify_aborted", "primary_verify")
              return
            }
            if (primaryStatus === "deleted") {
              const cleanup = await cleanupDeletedLocalMachine(owned.machineId, {
                expectedOwnerUserId: syncedSnapshot.userId,
                authGeneration: syncedSnapshot.authGeneration,
              })
              if (isAbortedByLifecycle()) return
              if (cleanup.outcome === "cleaned") {
                if (!triedSiblingPass) {
                  const sibling = pickBestOwnedLocalMachine(knownMachines, accountId, owned.machineId)
                  if (sibling) {
                    triedSiblingPass = true
                    candidate = sibling
                    continue
                  }
                }
                cleanedDeletedOwned = true
              } else if (cleanup.outcome === "rotated") {
                if (!triedSiblingPass) {
                  const rediscovery = await discoverLocalDaemonMachines()
                  if (isAbortedByLifecycle()) return
                  if (rediscovery.status === "unknown") {
                    if (
                      rediscovery.reason === "incompatible_shell"
                      || isDesktopRuntimeBootShellIncompatible()
                    ) {
                      commitStage({ kind: "incompatible_shell" })
                    } else if (isBrowserOffline()) {
                      commitOfflineBootError("deleted_cleanup")
                    } else {
                      commitDiscoveryUnknown(rediscovery.reason, "deleted_cleanup")
                    }
                    return
                  }
                  if (
                    rediscovery.machines.some(
                      (m) => m.ownerUserId === accountId && m.machineId === owned.machineId,
                    )
                  ) {
                    commitDiscoveryUnknown("cleanup_rotated", "deleted_cleanup")
                    return
                  }
                  knownMachines = rediscovery.machines
                  const sibling = pickBestOwnedLocalMachine(knownMachines, accountId, owned.machineId)
                  if (sibling) {
                    triedSiblingPass = true
                    candidate = sibling
                    continue
                  }
                  cleanedDeletedOwned = true
                } else {
                  commitDiscoveryUnknown("cleanup_rotated", "deleted_cleanup")
                  return
                }
              } else {
                const reason =
                  cleanup.outcome === "unknown_liveness"
                    ? "unknown_liveness"
                    : `cleanup_${cleanup.outcome}`
                commitDiscoveryUnknown(reason, "deleted_cleanup")
                return
              }
            }
          }
          if (cleanedDeletedOwned) {
            break
          }

          const startAt = Date.now()
          setLocalStageForAccount({
            kind: "pending",
            step: "starting",
            stage: "start_local",
            startedAtMs: startAt,
          })
          runToken.inFlight = true
          try {
            const started = await withBootTimeout(
              startLocalDaemon(owned.machineId, {
                expectedOwnerUserId: syncedSnapshot.userId,
                authGeneration: syncedSnapshot.authGeneration,
              }),
              localStepTimeoutMs,
              cancelOnTimeout,
            )
            if (isStepCancelled()) return
            if (started.busy) {
              commitSilentGenericBootError(
                "start_busy",
                "Desktop local start busy (start_busy)",
                "start_local",
              )
              return
            }
            if (started.success && !started.alreadyRunning) {
              reportDesktopBootTiming({ bootKind: "restart", bootTotalMs: Date.now() - startAt, ...(started.bootTiming ? { bootTiming: started.bootTiming } : {}) })
              void refreshLocalBridgeStatus().catch(() => {})
              commitStage({ kind: "connected", machineId: owned.machineId })
              return
            }
            if (started.alreadyRunning) {
              await verifyBridge(owned.machineId, "start_local", false)
              return
            }
            commitSilentGenericBootError(
              "start_failed",
              "Desktop local start failed (start_failed)",
              "start_local",
              { checkOffline: true },
            )
            return
          } catch {
            if (isAbortedByLifecycle()) return
            commitSilentGenericBootError(
              "launch_error_or_timeout",
              "Desktop local start failed (launch_error_or_timeout)",
              "start_local",
              { checkOffline: true, code: "native_boot_failed" },
            )
            return
          } finally {
            runToken.inFlight = false
          }
        }

        // 3. Confirmed Known([]) for this account: block offline cold starts; never pair while signed out.
        if (isBrowserOffline()) {
          commitOfflineBootError("local_boot")
          return
        }
        if (!latestRef.current.onlineAccount) {
          commitStage({ kind: "no_local_needed", reason: "signed_out_or_non_desktop" })
          return
        }

        runToken.inFlight = true
        let pairStartAt: number | null = null
        try {
          const outcome = await withBootTimeout(
            runUnifiedCmtAutoPair({
              accountId,
              isCancelled: isStepCancelled,
              signal: stepController.signal,
              onEligibilityEvaluated: () => {
                autoPairAttemptedRef.current.add(accountId)
              },
              onStarting: () => {
                if (!isStepCancelled()) {
                  pairStartAt = Date.now()
                  setLocalStageForAccount({
                    kind: "pending",
                    step: "starting",
                    stage: "auto_pair",
                    startedAtMs: pairStartAt,
                  })
                }
              },
              recordAutoPairResult: true,
              queryClient,
            }),
            localStepTimeoutMs,
            cancelOnTimeout,
          )
          if (isStepCancelled()) return

          if (outcome.kind === "paired") {
            if (pairStartAt !== null) {
              reportDesktopBootTiming({ bootKind: "first_pair", bootTotalMs: Date.now() - pairStartAt, ...(outcome.bootTiming ? { bootTiming: outcome.bootTiming } : {}) })
            }
            if (outcome.machineId) {
              commitStage({ kind: "connected", machineId: outcome.machineId })
            } else {
              commitDiscoveryUnknown("missing_paired_machine_id", "auto_pair")
            }
            return
          }

          if (outcome.kind === "incompatible_shell") {
            commitStage({ kind: "incompatible_shell" })
            return
          }

          if (outcome.kind === "discovery_unknown") {
            commitDiscoveryUnknown(outcome.reason, "auto_pair")
            return
          }

          if (outcome.kind === "pair_in_progress") {
            commitSilentGenericBootError(
              "pair_in_progress",
              "Desktop auto-pair already in progress (pair_in_progress)",
              "auto_pair",
            )
            return
          }

          if (outcome.kind === "pair_failed") {
            const offline = isBrowserOffline()
            reportDesktopBootClientError("Desktop auto-pair failed (pair_submit_failed)", {
              kind: "native_boot_failed",
              code: "native_boot_failed",
              state: { endpoint: "/api/community/machines/pair" },
            })
            if (offline) {
              commitOfflineBootError("auto_pair")
            } else {
              commitStage(makeGenericBootErrorStage("pair_submit_failed"), {
                probeReason: "pair_submit_failed",
                stallStage: "auto_pair",
              })
            }
            return
          }

          if (outcome.kind === "request_failed") {
            commitSilentGenericBootError(
              "pair_request_failed",
              "Desktop auto-pair failed (pair_request_failed)",
              "auto_pair",
              {
                checkOffline: true,
                code: "native_boot_failed",
                endpoint: "/api/community/machines/pair",
              },
            )
            return
          }

          if (outcome.kind === "ineligible") {
            if (outcome.reason === "pair_guard_blocked") {
              recordAutoPairGuardBlocked(accountId)
            }
            commitStage({ kind: "no_local_needed", reason: outcome.reason })
          }
        } catch {
          if (isAbortedByLifecycle()) return
          commitSilentGenericBootError(
            "pair_timeout",
            "Desktop auto-pair failed (pair_timeout)",
            "auto_pair",
            {
              checkOffline: true,
              code: "native_boot_failed",
              endpoint: "/api/community/machines/pair",
            },
          )
        } finally {
          runToken.inFlight = false
        }
      } catch {
        if (isAbortedByLifecycle()) return
        commitSilentGenericBootError(
          "unexpected_boot_error",
          "Desktop boot failed (unexpected_boot_error)",
          "local_boot",
          { checkOffline: true },
        )
      }
    }

    void run()
    return () => {
      effectDisposed = true
      if (!runToken.inFlight) {
        stepController.abort()
        if (activeOpRunRef.current === runToken) activeOpRunRef.current = null
      }
    }
  }, [
    accountId,
    bridgeVerifyRecheckDelaysMs,
    busyRecheckDelayMs,
    desktop,
    ensureAccountSynced,
    localStepTimeoutMs,
    nativeReady,
    onlineAccount,
    queryClient,
    retryNonce,
    setLocalStageForAccount,
  ])

  useEffect(() => {
    if (!desktop || typeof window === "undefined") return
    if (accountId) {
      void ensureAccountSynced(accountId)
    } else {
      const clearPromise = Promise.resolve(syncDesktopActiveAccount(null))
        .then(() => true)
        .catch(() => false)
      accountSyncRef.current = { accountId: null, promise: clearPromise }
    }
    const onOnline = () => {
      if (isBrowserOffline()) return
      if (terminalLatchRef.current === latestRef.current.checkKey) return
      if (getDesktopRuntimeBootSnapshot().phase === "error") {
        terminalLatchRef.current = null
        setRevealedCheckKey(null)
        setLocalStageForAccount({ kind: "pending", step: "checking" })
        void retryDesktopRuntimeBootNative()
        setRetryNonce((value) => value + 1)
        return
      }
      if (latestRef.current.localOfflineError || latestRef.current.localDiscoveryUnknown) {
        terminalLatchRef.current = null
        setRevealedCheckKey(null)
        setLocalStageForAccount({ kind: "pending", step: "checking" })
        setRetryNonce((value) => value + 1)
      }
    }
    window.addEventListener("online", onOnline)
    return () => {
      window.removeEventListener("online", onOnline)
      const clearPromise = Promise.resolve(syncDesktopActiveAccount(null))
        .then(() => true)
        .catch(() => false)
      accountSyncRef.current = { accountId: null, promise: clearPromise }
    }
  }, [accountId, desktop, ensureAccountSynced, setLocalStageForAccount])

  const localOfflineError = localStage.kind === "error" && localStage.offline
  const localDiscoveryUnknown = localStage.kind === "discovery_unknown"

  useLayoutEffect(() => {
    latestRef.current = {
      checkKey,
      onlineAccount,
      localOfflineError,
      localDiscoveryUnknown,
    }
  }, [checkKey, localDiscoveryUnknown, localOfflineError, onlineAccount])

  useEffect(() => {
    if (!desktop) return
    for (const machine of machines) {
      if (isPresenceOnline(machine.status)) {
        markLocalMachineOnline(machine.id)
      }
    }
  }, [desktop, machines])

  const onRetry = useCallback(() => {
    recordClientErrorBreadcrumb("boot:retry")
    const nativeIsError = getDesktopRuntimeBootSnapshot().phase === "error"
    const retryState = buildDesktopBootRetryTelemetryState({
      nativeIsError,
      ipcFailureReason: getLastDesktopBootIpcFailureReason(),
      nativeBlocking: getLastDesktopNativeBootBlockingState(),
      localBlocking,
    })
    reportDesktopBootClientError(formatDesktopBootRetryMessage(retryState), {
      kind: "ui_retry",
      code: "ui_retry",
      force: true,
      ...(retryState ? { state: retryState } : {}),
    })
    if (getLocalDaemonStateSnapshot().autoPairGuardBlockedAccountId === accountId) {
      recordAutoPairGuardBlocked(null)
    }
    setRevealedCheckKey(null)
    setLocalStageForAccount({ kind: "pending", step: "checking" })
    // Rust launcher owns slot repair/re-provision on proven slot failure; Web only retries
    // native runtime prep when the live native boot stream itself is in "error".
    if (nativeIsError) void retryDesktopRuntimeBootNative()
    void reloadIfNewerDocumentAvailable(2_000).catch(() => false)
    setRetryNonce((value) => value + 1)
  }, [accountId, localBlocking, setLocalStageForAccount])

  return buildDesktopRuntimeBootState({
    desktop,
    nativeSnapshot,
    localStage,
    checkingRevealed,
    startingElapsedMs,
    onRetry,
  })
}

function errorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim()
  if (error instanceof Error && error.message) return error.message
  return msg.community_machines_pair_connect_failed()
}

export function useDesktopLocalReconnect({
  accountId,
  origin,
  source,
}: {
  accountId: string | null | undefined
  origin: ReturnType<typeof useCommunityMutationOrigin>
  source: ReturnType<typeof useCommunityViewSource>
}) {
  const reconnectIfLocal = useCallback(
    async (machineId: string): Promise<LocalReconnectOutcome> => {
      if (!isDesktopLocalDaemonSupported()) return { status: "not_local" }
      if (isLocalMachineReconnecting(machineId)) return { status: "already_in_progress" }

      let finish: ((options?: { keepUntilOnlineMs?: number }) => void) | null = null
      try {
        const discovery = await discoverLocalDaemonMachines()
        if (discovery.status !== "known") return { status: "not_local" }
        const localMachines = discovery.machines
        if (!findLocalMachineForAccount(localMachines, machineId, accountId)) return { status: "not_local" }
        if (getLocalDaemonStateSnapshot().reconnectingMachineIds.size > 0) {
          return { status: "already_in_progress" }
        }

        const capability = await fetchDaemonRuntimeCapability().catch(() => null)
        if (!capability?.available) {
          return {
            status: "fallback",
            reason: capability?.reason
              ?? msg.community_onboarding_desktop_reconnect_auto_unavailable(),
          }
        }

        const assert = source.tryCapture()
        if (!assert) return { status: "fallback" }

        if (accountId) {
          await syncDesktopActiveAccount(accountId)
          assert()
        }
        const synced = getSyncedDesktopAccountSnapshot()
        const legacyOutdatedShell = isDesktopAccountSyncOutdated()
        if (legacyOutdatedShell) {
          if (!accountId) {
            return { status: "fallback", reason: msg.community_onboarding_desktop_reconnect_account_required() }
          }
        } else if (!synced || !synced.userId || (accountId && synced.userId !== accountId)) {
          return { status: "fallback", reason: msg.community_onboarding_desktop_reconnect_account_required() }
        }

        finish = beginLocalMachineReconnect(machineId)
        const token = origin.begin().token
        assert()
        const { tokenId } = await origin.runWith(
          token,
          (options) => webSdk.machines.reconnect(machineId, options),
          { signal: assert.signal, assertActive: assert },
        )
        assert()
        const result = await pairLocalDaemon(
          tokenId,
          machineId,
          legacyOutdatedShell
            ? undefined
            : {
                expectedOwnerUserId: synced!.userId,
                authGeneration: synced!.authGeneration,
              },
        )
        assert()
        if (!result.success) {
          finish()
          if (result.busy) return { status: "already_in_progress" }
          const reason = result.message || msg.community_machines_pair_connect_failed()
          toast.error(reason)
          return { status: "fallback", reason }
        }
        finish({ keepUntilOnlineMs: LOCAL_RECONNECT_SETTLE_MS })
        void refreshLocalBridgeStatus()
        toast.success(msg.community_machines_pair_reconnecting())
        return { status: "started" }
      } catch (error) {
        finish?.()
        if (error instanceof DOMException && error.name === "AbortError") return { status: "already_in_progress" }
        if (isApiErrorCode(error, "MACHINE_LIMIT_REACHED")) return { status: "limit_reached" }
        const reason = errorMessage(error)
        toast.error(reason)
        return { status: "fallback", reason }
      }
    },
    [accountId, origin, source],
  )

  return { reconnectIfLocal }
}
