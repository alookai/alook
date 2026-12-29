"use client"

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
  type LocalDaemonMachine,
  type LocalDaemonStateSnapshot,
} from "@/lib/community/desktop-local-daemon"
import {
  buildDesktopRuntimeBootState,
  confirmLocalMachineDeletedOnPrimary,
  isBridgeVerifiedForMachine,
  isBrowserOffline,
  isEarlyBridgePassThroughInstallSource,
  isExternalBridgeInstallSource,
  makeGenericBootErrorStage,
  makeOfflineBootErrorStage,
  runUnifiedCmtAutoPair,
  waitForAbortableDelay,
  withBootTimeout,
  type DesktopRuntimeBootStateProjection,
  type LocalBootStage,
} from "@/lib/community/desktop-local-daemon-lifecycle"
import {
  DESKTOP_RUNTIME_BOOT_CHECK_REVEAL_MS,
  DESKTOP_RUNTIME_BOOT_STARTING_TICK_MS,
  getDesktopRuntimeBootSnapshot,
  getLastDesktopBootIpcFailureReason,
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
const LOCAL_BUSY_RECHECK_MAX_ATTEMPTS = 2
const LOCAL_BUSY_RECHECK_DELAY_MS = 1_500

export type LocalReconnectOutcome =
  | { status: "started" }
  | { status: "already_in_progress" }
  | { status: "not_local" }
  | { status: "limit_reached" }
  | { status: "fallback"; reason?: string }

export type DesktopRuntimeBootState = DesktopRuntimeBootStateProjection

function isTerminalPassThroughStage(stage: LocalBootStage): boolean {
  return (
    stage.kind === "connected"
    || stage.kind === "incompatible_shell"
    || stage.kind === "reconnect_required"
    || (stage.kind === "no_local_needed" && stage.reason !== "signed_out_or_non_desktop")
  )
}

function pickBestOwnedLocalMachine(
  machines: readonly LocalDaemonMachine[],
  accountId: string,
  excludeMachineId?: string,
): LocalDaemonMachine | undefined {
  const owned = machines.filter(
    (m) => m.ownerUserId === accountId && m.machineId !== excludeMachineId,
  )
  return (
    owned.find((m) => m.running && m.hasLaunchRecord)
    ?? owned.find((m) => !m.busy && m.hasLaunchRecord)
    ?? owned.find((m) => m.hasLaunchRecord)
    ?? owned[0]
  )
}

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
}: {
  accountId: string
  onlineAccount?: boolean
  localStepTimeoutMs?: number
  busyRecheckDelayMs?: number
}): DesktopRuntimeBootState {
  const desktop = isTauri() && isDesktop()
  const queryClient = useQueryClient()
  const nativeSnapshot = useSyncExternalStore(
    desktop ? subscribeDesktopRuntimeBoot : () => () => {},
    getDesktopRuntimeBootSnapshot,
    getDesktopRuntimeBootSnapshot,
  )

  const { machines } = useMachines({ enabled: desktop })

  const [stageState, setStageState] = useState<{ accountId: string; stage: LocalBootStage }>(() => ({
    accountId,
    stage: desktop
      ? { kind: "pending", step: "checking" }
      : { kind: "no_local_needed", reason: "signed_out_or_non_desktop" },
  }))
  const [revealedCheckKey, setRevealedCheckKey] = useState<string | null>(null)
  const [startingTickNowMs, setStartingTickNowMs] = useState(0)
  const [retryNonce, setRetryNonce] = useState(0)

  const localStage: LocalBootStage =
    stageState.accountId === accountId
      ? stageState.stage
      : desktop
        ? { kind: "pending", step: "checking" }
        : { kind: "no_local_needed", reason: "signed_out_or_non_desktop" }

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
    (stage: LocalBootStage) => {
      const label = stage.kind === "pending" ? stage.step : stage.kind
      recordClientErrorBreadcrumb(`boot:${label}`)
      setStageState({ accountId, stage })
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
    const commitStage = (stage: LocalBootStage) => {
      if (isAbortedByLifecycle()) return
      if (isTerminalPassThroughStage(stage)) {
        terminalLatchRef.current = latchKey
      }
      setLocalStageForAccount(stage)
    }
    const reportExternalReuseOnce = (machineId: string, durationMs: number) => {
      const key = `${accountId}:${machineId}`
      if (externalReusedReportedRef.current.has(key)) return
      externalReusedReportedRef.current.add(key)
      reportExternalBridgeReused(durationMs)
    }
    const commitSilentGenericBootError = (
      reason: string,
      message: string,
      checkOffline = false,
    ) => {
      if (checkOffline && isBrowserOffline()) {
        commitStage(makeOfflineBootErrorStage())
        return
      }
      reportDesktopBootClientError(message, {
        kind: "native_boot_failed",
        code: reason,
      })
      commitStage(makeGenericBootErrorStage(reason))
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
              true,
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
          commitStage(
            isBrowserOffline()
              ? makeOfflineBootErrorStage()
              : { kind: "discovery_unknown", reason: discovery.reason },
          )
          return
        }
        let knownMachines = discovery.machines
        let candidate = pickBestOwnedLocalMachine(knownMachines, accountId)
        let triedSiblingPass = false
        let busyRecheckAttempts = 0
        let busyRecheckStartedAt: number | null = null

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
            const recheckedBridge = await refreshLocalBridgeStatus().catch(() => null)
            if (isAbortedByLifecycle()) return
            if (isBridgeVerifiedForMachine(recheckedBridge, accountId, owned.machineId)) {
              commitStage({ kind: "connected", machineId: recheckedBridge.machineId })
              return
            }
            commitStage({ kind: "discovery_unknown", reason: "bridge_unavailable" })
            return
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
                commitStage(
                  isBrowserOffline()
                    ? makeOfflineBootErrorStage()
                    : { kind: "discovery_unknown", reason: rediscovery.reason },
                )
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
            commitStage(makeGenericBootErrorStage("machine_busy"))
            return
          }
          const syncedSnapshot = getSyncedDesktopAccountSnapshot()
          if (!syncedSnapshot || syncedSnapshot.userId !== accountId) {
            commitSilentGenericBootError(
              "account_sync_mismatch",
              "Desktop account snapshot mismatch (account_sync_mismatch)",
              true,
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
              commitStage({ kind: "discovery_unknown", reason: "primary_verify_timeout" })
              return
            }
            if (isAbortedByLifecycle()) return
            if (primaryStatus === "aborted") {
              commitStage({ kind: "discovery_unknown", reason: "primary_verify_aborted" })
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
                    commitStage(
                      rediscovery.reason === "incompatible_shell" || isDesktopRuntimeBootShellIncompatible()
                        ? { kind: "incompatible_shell" }
                        : isBrowserOffline()
                          ? makeOfflineBootErrorStage()
                          : { kind: "discovery_unknown", reason: rediscovery.reason },
                    )
                    return
                  }
                  if (
                    rediscovery.machines.some(
                      (m) => m.ownerUserId === accountId && m.machineId === owned.machineId,
                    )
                  ) {
                    commitStage({ kind: "discovery_unknown", reason: "cleanup_rotated" })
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
                  commitStage({ kind: "discovery_unknown", reason: "cleanup_rotated" })
                  return
                }
              } else {
                commitStage({
                  kind: "discovery_unknown",
                  reason: cleanup.outcome === "unknown_liveness" ? "unknown_liveness" : `cleanup_${cleanup.outcome}`,
                })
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
              )
              return
            }
            if (started.success && !started.alreadyRunning) {
              reportDesktopBootTiming({ bootKind: "restart", bootTotalMs: Date.now() - startAt, ...(started.bootTiming ? { bootTiming: started.bootTiming } : {}) })
              void refreshLocalBridgeStatus()
              commitStage({ kind: "connected", machineId: owned.machineId })
              return
            }
            if (started.alreadyRunning) {
              const verifiedBridge = await refreshLocalBridgeStatus().catch(() => null)
              if (isStepCancelled()) return
              if (isBridgeVerifiedForMachine(verifiedBridge, accountId, owned.machineId)) {
                commitStage({ kind: "connected", machineId: verifiedBridge.machineId })
                return
              }
              commitStage({ kind: "discovery_unknown", reason: "bridge_unavailable" })
              return
            }
            commitSilentGenericBootError(
              "start_failed",
              "Desktop local start failed (start_failed)",
              true,
            )
            return
          } catch {
            if (isAbortedByLifecycle()) return
            if (isBrowserOffline()) {
              commitStage(makeOfflineBootErrorStage())
              return
            }
            reportDesktopBootClientError("Desktop local start failed (launch_error_or_timeout)", {
              kind: "native_boot_failed",
              code: "native_boot_failed",
            })
            commitStage(makeGenericBootErrorStage("launch_error_or_timeout"))
            return
          } finally {
            runToken.inFlight = false
          }
        }

        // 3. Confirmed Known([]) for this account: block offline cold starts; never pair while signed out.
        if (isBrowserOffline()) {
          commitStage(makeOfflineBootErrorStage())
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
              commitStage({
                kind: "discovery_unknown",
                reason: "missing_paired_machine_id",
              })
            }
            return
          }

          if (outcome.kind === "incompatible_shell") {
            commitStage({ kind: "incompatible_shell" })
            return
          }

          if (outcome.kind === "discovery_unknown") {
            commitStage({ kind: "discovery_unknown", reason: outcome.reason })
            return
          }

          if (outcome.kind === "pair_in_progress") {
            commitSilentGenericBootError(
              "pair_in_progress",
              "Desktop auto-pair already in progress (pair_in_progress)",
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
            commitStage(
              offline
                ? makeOfflineBootErrorStage()
                : makeGenericBootErrorStage("pair_submit_failed"),
            )
            return
          }

          if (outcome.kind === "request_failed") {
            if (isBrowserOffline()) {
              commitStage(makeOfflineBootErrorStage())
              return
            }
            reportDesktopBootClientError("Desktop auto-pair failed (pair_request_failed)", {
              kind: "native_boot_failed",
              code: "native_boot_failed",
              state: { endpoint: "/api/community/machines/pair" },
            })
            commitStage(makeGenericBootErrorStage("pair_request_failed"))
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
          if (isBrowserOffline()) {
            commitStage(makeOfflineBootErrorStage())
            return
          }
          reportDesktopBootClientError("Desktop auto-pair failed (pair_timeout)", {
            kind: "native_boot_failed",
            code: "native_boot_failed",
            state: { endpoint: "/api/community/machines/pair" },
          })
          commitStage(makeGenericBootErrorStage("pair_timeout"))
        } finally {
          runToken.inFlight = false
        }
      } catch {
        if (isAbortedByLifecycle()) return
        commitSilentGenericBootError(
          "unexpected_boot_error",
          "Desktop boot failed (unexpected_boot_error)",
          true,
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
    const ipcFailureReason = getLastDesktopBootIpcFailureReason()
    reportDesktopBootClientError("Desktop runtime boot retry", {
      kind: "ui_retry",
      code: "ui_retry",
      force: true,
      ...(ipcFailureReason ? { state: { ipcFailureReason } } : {}),
    })
    if (getLocalDaemonStateSnapshot().autoPairGuardBlockedAccountId === accountId) {
      recordAutoPairGuardBlocked(null)
    }
    setRevealedCheckKey(null)
    setLocalStageForAccount({ kind: "pending", step: "checking" })
    // Rust launcher owns slot repair/re-provision on proven slot failure; Web only retries
    // native runtime prep when the live native boot stream itself is in "error".
    if (getDesktopRuntimeBootSnapshot().phase === "error") {
      void retryDesktopRuntimeBootNative()
    }
    void reloadIfNewerDocumentAvailable(2_000).catch(() => false)
    setRetryNonce((value) => value + 1)
  }, [accountId, setLocalStageForAccount])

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
  return "Couldn't connect this computer."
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
              ?? "Automatic setup isn't available on this computer. Try restarting Alook or reconnect manually.",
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
            return { status: "fallback", reason: "Active desktop account is required to reconnect." }
          }
        } else if (!synced || !synced.userId || (accountId && synced.userId !== accountId)) {
          return { status: "fallback", reason: "Active desktop account is required to reconnect." }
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
          const reason = result.message || "Couldn't connect this computer."
          toast.error(reason)
          return { status: "fallback", reason }
        }
        finish({ keepUntilOnlineMs: LOCAL_RECONNECT_SETTLE_MS })
        void refreshLocalBridgeStatus()
        toast.success("Reconnecting machine…")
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

export function useSyncDesktopRuntimeBootBlocking(
  blocking: boolean,
  onBlockingChange: (blocking: boolean) => void,
): void {
  useEffect(() => {
    onBlockingChange(blocking)
  }, [blocking, onBlockingChange])

  useEffect(() => () => {
    onBlockingChange(false)
  }, [onBlockingChange])
}
