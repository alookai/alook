"use client"

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { isDesktop, isPresenceOnline, isTauri, tauriInvoke } from "@alook/shared"
import { recordClientErrorBreadcrumb } from "@alook/shared/client-errors/collector"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import type { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import type { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useMachines } from "@/hooks/community/use-machines"
import { apiFetch } from "@/lib/api/client"
import {
  beginLocalMachineReconnect,
  clearSuppressedLocalAutoRestart,
  fetchDaemonAutoPairEligibility,
  fetchDaemonRuntimeCapability,
  findLocalMachineForAccount,
  getLocalDaemonStateSnapshot,
  isAnyLocalDaemonOperationBusy,
  isDesktopLocalDaemonSupported,
  isLocalAutoRestartSuppressed,
  isLocalMachineReconnecting,
  listLocalDaemonMachines,
  LOCAL_RECONNECT_SETTLE_MS,
  markLocalMachineOnline,
  pairLocalDaemon,
  recordAutoPairedLocalMachine,
  reserveLocalDaemonOperation,
  startLocalDaemon,
  subscribeLocalDaemonState,
  type DaemonRuntimeCapability,
  type LocalDaemonStateSnapshot,
} from "@/lib/community/desktop-local-daemon"
import {
  DESKTOP_RUNTIME_BOOT_CHECK_REVEAL_MS,
  DESKTOP_RUNTIME_BOOT_STARTING_TICK_MS,
  getDesktopRuntimeBootSnapshot,
  reportDesktopBootClientError,
  reportDesktopBootTiming,
  retryDesktopRuntimeBootNative,
  subscribeDesktopRuntimeBoot,
  type DesktopBootReceiptTiming,
  type DesktopRuntimeBootPhase,
  type DesktopRuntimeStartingStage,
} from "@/lib/community/desktop-runtime-boot"
import {
  getSyncedDesktopAccountSnapshot,
  refreshLocalBridgeStatus,
  syncDesktopActiveAccount,
} from "@/lib/community/notifications/desktop-local-bridge"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"

const AUTO_RESTART_MAX_ATTEMPTS = 2
export const AUTO_RESTART_COOLDOWN_MS = 30_000
/**
 * Must remain strictly greater than Rust's `DAEMON_PAIR_TIMEOUT` (60s in
 * `src/desktop/src-tauri/src/daemon_commands.rs`) so native command timeouts
 * settle cleanly before Web aborts a cold-boot pairing attempt.
 */
export const LOCAL_BOOT_STEP_TIMEOUT_MS = 75_000
const OFFLINE_BOOT_ERROR_MESSAGE = "You’re offline. Reconnect and try again."
const GENERIC_BOOT_ERROR_MESSAGE = "Check your connection and try again."

export type LocalReconnectOutcome =
  | { status: "started" }
  | { status: "already_in_progress" }
  | { status: "not_local" }
  | { status: "limit_reached" }
  | { status: "fallback"; reason?: string }

export interface DesktopRuntimeBootState {
  blocking: boolean
  phase: DesktopRuntimeBootPhase
  downloadedBytes: number
  totalBytes: number | null
  offline: boolean
  errorMessage: string | null
  checkingRevealed: boolean
  startingStage: DesktopRuntimeStartingStage | null
  startingElapsedMs: number
  onRetry: () => void
}

type LocalBootStage =
  | { kind: "checking" }
  | { kind: "starting"; stage: DesktopRuntimeStartingStage; startedAtMs: number }
  | { kind: "ready" }
  | { kind: "error"; message: string; offline: boolean; retryBypassCachedSlot: boolean }

function makeOfflineBootErrorStage(): LocalBootStage {
  return {
    kind: "error",
    message: OFFLINE_BOOT_ERROR_MESSAGE,
    offline: true,
    retryBypassCachedSlot: false,
  }
}

function makeGenericBootErrorStage(retryBypassCachedSlot = false): LocalBootStage {
  return {
    kind: "error",
    message: GENERIC_BOOT_ERROR_MESSAGE,
    offline: false,
    retryBypassCachedSlot,
  }
}

type UnifiedCmtAutoPairOutcome =
  | { kind: "unready" }
  | { kind: "pair_in_progress" }
  | { kind: "ineligible" }
  | { kind: "paired"; machineId: string | null; bootTiming?: DesktopBootReceiptTiming }
  | { kind: "pair_failed"; message: string }
  | { kind: "request_failed" }

function isNonRuntimePairFailure(message: string): boolean {
  return /active desktop account|expected desktop account|belongs to a different account|already in progress|busy|cancelled|canceled|invalid pairing token|unavailable on this client/i.test(
    message,
  )
}

function isPairConflictError(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 409) return true
  if (
    typeof error === "object"
    && error !== null
    && "status" in error
    && (error as { status?: unknown }).status === 409
  ) {
    return true
  }
  return error instanceof Error && error.message === "MACHINE_LIMIT_REACHED"
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

function withBootTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.()
      reject(new Error("BOOT_STEP_TIMEOUT"))
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function runUnifiedCmtAutoPair({
  accountId,
  isCancelled,
  signal,
  onEligibilityEvaluated,
  onStarting,
  recordAutoPairResult,
  queryClient,
}: {
  accountId: string
  isCancelled: () => boolean
  signal?: AbortSignal
  onEligibilityEvaluated?: (context: { pairInProgress: boolean }) => void
  onStarting?: () => void
  recordAutoPairResult?: boolean
  queryClient?: QueryClient
}): Promise<UnifiedCmtAutoPairOutcome> {
  const eligibility = await fetchDaemonAutoPairEligibility().catch(() => null)
  if (isCancelled() || !eligibility) {
    return { kind: "unready" }
  }
  const pairInProgress = Boolean(eligibility.pairInProgress)
  onEligibilityEvaluated?.({ pairInProgress })
  if (pairInProgress) {
    return { kind: "pair_in_progress" }
  }
  if (
    !eligibility.eligible
    || eligibility.pairGuardBlocked
    || eligibility.hasOwnedLocalMachine
    || eligibility.manualStopSuppressed
  ) {
    if (eligibility.hasOwnedLocalMachine && recordAutoPairResult) {
      const ownedMachines = await listLocalDaemonMachines().catch(() => [])
      const ownedMachine = ownedMachines.find((m) => m.ownerUserId === accountId)
      if (!isCancelled() && ownedMachine) {
        recordAutoPairedLocalMachine(accountId, ownedMachine.machineId)
        if (queryClient) {
          void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
        }
      }
    }
    return { kind: "ineligible" }
  }

  onStarting?.()
  try {
    const response = await apiFetch<{ tokenId?: unknown }>("/api/community/machines/pair", {
      method: "POST",
      ...(signal ? { signal } : {}),
    })
    if (isCancelled()) return { kind: "unready" }
    const tokenId = typeof response?.tokenId === "string" ? response.tokenId.trim() : ""
    if (!tokenId.startsWith("cmt_")) {
      return { kind: "ineligible" }
    }
    const synced = getSyncedDesktopAccountSnapshot()
    if (!synced || synced.userId !== accountId) {
      return { kind: "unready" }
    }
    const paired = await pairLocalDaemon(tokenId, null, {
      expectedOwnerUserId: synced.userId,
      authGeneration: synced.authGeneration,
    })
    if (isCancelled()) return { kind: "unready" }
    if (!paired.success) {
      return { kind: "pair_failed", message: paired.message }
    }
    const [refreshedMachines, refreshedBridge] = await Promise.all([
      listLocalDaemonMachines().catch(() => []),
      refreshLocalBridgeStatus().catch(() => null),
    ])
    if (isCancelled()) return { kind: "unready" }
    const pairedMachineId =
      paired.machineId
      || (
        refreshedBridge?.available
        && refreshedBridge.ownerUserId === accountId
        && refreshedBridge.machineId
      )
      || refreshedMachines.find((m) => m.ownerUserId === accountId)?.machineId
      || null
    if (recordAutoPairResult && pairedMachineId) {
      recordAutoPairedLocalMachine(accountId, pairedMachineId)
    }
    if (queryClient) {
      void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
    }
    return { kind: "paired", machineId: pairedMachineId, ...(paired.bootTiming ? { bootTiming: paired.bootTiming } : {}) }
  } catch (error) {
    if (isCancelled()) return { kind: "unready" }
    if (isPairConflictError(error)) return { kind: "ineligible" }
    return { kind: "request_failed" }
  }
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
 *   stopped local start + silent first-login `cmt_` auto-pair with bounded timeout & Retry).
 * - Owns background focus/online auto-restart scheduling, active account sync, and
 *   disconnect suppression recovery after Logo boot completes.
 */
export function useDesktopRuntimeBoot({
  accountId,
  onlineAccount = true,
  localStepTimeoutMs = LOCAL_BOOT_STEP_TIMEOUT_MS,
}: {
  accountId: string
  onlineAccount?: boolean
  localStepTimeoutMs?: number
}): DesktopRuntimeBootState {
  const desktop = isTauri() && isDesktop()
  const queryClient = useQueryClient()
  const nativeSnapshot = useSyncExternalStore(
    desktop ? subscribeDesktopRuntimeBoot : () => () => {},
    getDesktopRuntimeBootSnapshot,
    getDesktopRuntimeBootSnapshot,
  )

  const { machines, data: machinesData, isSuccess } = useMachines({ enabled: desktop })
  const machinesReady = Boolean(
    desktop && isSuccess && machinesData?.complete !== false && machinesData?.observed !== false,
  )

  const [stageState, setStageState] = useState<{ accountId: string; stage: LocalBootStage }>(() => ({
    accountId,
    stage: desktop ? { kind: "checking" } : { kind: "ready" },
  }))
  const [revealedCheckKey, setRevealedCheckKey] = useState<string | null>(null)
  const [startingTickNowMs, setStartingTickNowMs] = useState(0)
  const [retryNonce, setRetryNonce] = useState(0)

  const localStage: LocalBootStage =
    stageState.accountId === accountId
      ? stageState.stage
      : desktop
        ? { kind: "checking" }
        : { kind: "ready" }

  const latestRef = useRef({
    machines,
    machinesReady,
    onlineAccount,
    bootReady: !desktop || (nativeSnapshot.phase === "ready" && localStage.kind === "ready"),
    localOfflineError: localStage.kind === "error" && localStage.offline,
    nativePhase: nativeSnapshot.phase,
  })
  const inFlightBackgroundRef = useRef(false)
  const capabilityRef = useRef<DaemonRuntimeCapability | null>(null)
  const attemptsRef = useRef(new Map<string, { attempts: number; lastAttemptAt: number }>())
  const prevStatusRef = useRef(new Map<string, string | undefined>())
  const autoPairAttemptedRef = useRef(new Set<string>())
  const bootUnreadyAccountRef = useRef<string | null>(null)
  const accountSyncRef = useRef<{ accountId: string | null; promise: Promise<boolean> }>({
    accountId: null,
    promise: Promise.resolve(true),
  })
  const mountedRef = useRef(true)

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
      recordClientErrorBreadcrumb(`boot:${stage.kind}`)
      setStageState({ accountId, stage })
    },
    [accountId],
  )

  // Reveal "Preparing Alook…" only if checking lasts >= 220ms (zero flash on <= 500ms fast path).
  const isCheckingPhase =
    desktop
    && localStage.kind === "checking"
    && (nativeSnapshot.phase === "checking" || nativeSnapshot.phase === "ready")
  const checkKey = `${accountId}:${retryNonce}`
  const checkingRevealed = isCheckingPhase && revealedCheckKey === checkKey

  useEffect(() => {
    if (!isCheckingPhase) return
    const timer = setTimeout(() => {
      setRevealedCheckKey(checkKey)
    }, DESKTOP_RUNTIME_BOOT_CHECK_REVEAL_MS)
    return () => clearTimeout(timer)
  }, [checkKey, isCheckingPhase])

  const startingStartedAtMs =
    desktop && nativeSnapshot.phase === "ready" && localStage.kind === "starting"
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

  // Drive initial Logo-screen fast-check, stopped local start, and first-login silent cmt_ auto-pair
  // strictly after native runtime prep reaches "ready". Every exit path settles to ready or error.
  useEffect(() => {
    if (!desktop || !accountId) return
    if (nativeSnapshot.phase !== "ready") return

    let effectDisposed = false
    let stepTimedOut = false
    const stepController = new AbortController()
    const isStepCancelled = () => effectDisposed || stepTimedOut
    const cancelOnTimeout = () => {
      stepTimedOut = true
      stepController.abort()
    }

    const run = async () => {
      try {
        const synced = await ensureAccountSynced(accountId)
        if (effectDisposed) return
        if (!synced) {
          setLocalStageForAccount(
            isBrowserOffline() ? makeOfflineBootErrorStage() : makeGenericBootErrorStage(),
          )
          return
        }

        // 1. Fast check (<= 500ms): already running Bridge v1 for active account -> instant entry.
        const bridge = await refreshLocalBridgeStatus().catch(() => null)
        if (effectDisposed) return
        if (bridge?.available && bridge.ownerUserId === accountId) {
          if (autoPairAttemptedRef.current.has(accountId)) {
            let discoveredId = bridge.machineId
            if (!discoveredId) {
              const discoveredMachines = await listLocalDaemonMachines().catch(() => [])
              if (effectDisposed) return
              discoveredId =
                discoveredMachines.find((m) => m.ownerUserId === accountId)?.machineId ?? null
            }
            if (discoveredId) {
              recordAutoPairedLocalMachine(accountId, discoveredId)
              void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
            }
          }
          setLocalStageForAccount({ kind: "ready" })
          return
        }

        // 2. Inspect local machines (respects Disconnect suppression and launch record presence).
        const localMachines = await listLocalDaemonMachines().catch(() => [])
        if (effectDisposed) return
        const owned = localMachines.find(
          (m) => m.ownerUserId === accountId && findLocalMachineForAccount(localMachines, m.machineId, accountId),
        )

        if (owned) {
          if (autoPairAttemptedRef.current.has(accountId)) {
            recordAutoPairedLocalMachine(accountId, owned.machineId)
            void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
          }
          if (owned.running || isLocalAutoRestartSuppressed(owned.machineId) || !owned.hasLaunchRecord) {
            setLocalStageForAccount({ kind: "ready" })
            return
          }
          const syncedSnapshot = getSyncedDesktopAccountSnapshot()
          if (!syncedSnapshot || syncedSnapshot.userId !== accountId) {
            setLocalStageForAccount(
              isBrowserOffline() ? makeOfflineBootErrorStage() : makeGenericBootErrorStage(),
            )
            return
          }
          const startAt = Date.now()
          setLocalStageForAccount({ kind: "starting", stage: "start_local", startedAtMs: startAt })
          const releaseOp = reserveLocalDaemonOperation()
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
            if (started.success || started.alreadyRunning) {
              if (started.success && !started.alreadyRunning) reportDesktopBootTiming({ bootKind: "restart", bootTotalMs: Date.now() - startAt, ...(started.bootTiming ? { bootTiming: started.bootTiming } : {}) })
              void refreshLocalBridgeStatus()
              setLocalStageForAccount({ kind: "ready" })
              return
            }
            setLocalStageForAccount(
              isBrowserOffline() ? makeOfflineBootErrorStage() : makeGenericBootErrorStage(true),
            )
            return
          } catch {
            if (effectDisposed) return
            if (isBrowserOffline()) {
              setLocalStageForAccount(makeOfflineBootErrorStage())
              return
            }
            reportDesktopBootClientError("Desktop local start failed (launch_error_or_timeout)", {
              kind: "native_boot_failed",
              code: "native_boot_failed",
            })
            setLocalStageForAccount(makeGenericBootErrorStage(true))
            return
          } finally {
            releaseOp()
          }
        }

        // 3. Zero owned local machines: block offline cold starts until reconnected; never pair while unauthenticated.
        if (isBrowserOffline()) {
          setLocalStageForAccount(makeOfflineBootErrorStage())
          return
        }
        if (!latestRef.current.onlineAccount) {
          setLocalStageForAccount({ kind: "ready" })
          return
        }

        const releaseOp = reserveLocalDaemonOperation()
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
                  setLocalStageForAccount({ kind: "starting", stage: "auto_pair", startedAtMs: pairStartAt })
                }
              },
              recordAutoPairResult: true,
              queryClient,
            }),
            localStepTimeoutMs,
            cancelOnTimeout,
          )
          if (isStepCancelled()) return

          if (outcome.kind === "paired" && pairStartAt !== null) {
            reportDesktopBootTiming({ bootKind: "first_pair", bootTotalMs: Date.now() - pairStartAt, ...(outcome.bootTiming ? { bootTiming: outcome.bootTiming } : {}) })
          }

          if (outcome.kind === "pair_in_progress") {
            setLocalStageForAccount(makeGenericBootErrorStage())
            return
          }

          if (outcome.kind === "pair_failed") {
            const offline = isBrowserOffline()
            reportDesktopBootClientError("Desktop auto-pair failed (pair_submit_failed)", {
              kind: "native_boot_failed",
              code: "native_boot_failed",
              state: { endpoint: "/api/community/machines/pair" },
            })
            setLocalStageForAccount(
              offline
                ? makeOfflineBootErrorStage()
                : makeGenericBootErrorStage(!isNonRuntimePairFailure(outcome.message)),
            )
            return
          }

          if (outcome.kind === "request_failed") {
            if (isBrowserOffline()) {
              setLocalStageForAccount(makeOfflineBootErrorStage())
              return
            }
            reportDesktopBootClientError("Desktop auto-pair failed (pair_request_failed)", {
              kind: "native_boot_failed",
              code: "native_boot_failed",
              state: { endpoint: "/api/community/machines/pair" },
            })
            setLocalStageForAccount(makeGenericBootErrorStage())
            return
          }

          if (outcome.kind === "unready") {
            bootUnreadyAccountRef.current = accountId
          }
          setLocalStageForAccount({ kind: "ready" })
        } catch {
          if (effectDisposed) return
          if (isBrowserOffline()) {
            setLocalStageForAccount(makeOfflineBootErrorStage())
            return
          }
          reportDesktopBootClientError("Desktop auto-pair failed (pair_timeout)", {
            kind: "native_boot_failed",
            code: "native_boot_failed",
            state: { endpoint: "/api/community/machines/pair" },
          })
          setLocalStageForAccount(makeGenericBootErrorStage())
        } finally {
          releaseOp()
        }
      } catch {
        if (effectDisposed) return
        setLocalStageForAccount(
          isBrowserOffline() ? makeOfflineBootErrorStage() : makeGenericBootErrorStage(),
        )
      }
    }

    void run()
    return () => {
      effectDisposed = true
      stepController.abort()
    }
  }, [
    accountId,
    desktop,
    ensureAccountSynced,
    localStepTimeoutMs,
    nativeSnapshot.phase,
    queryClient,
    retryNonce,
    setLocalStageForAccount,
  ])

  const evaluateBackgroundAutoRestart = useCallback(async () => {
    const current = latestRef.current
    if (!mountedRef.current || !current.bootReady || !current.machinesReady || !isDesktopLocalDaemonSupported()) {
      return
    }
    if (isBrowserOffline() || inFlightBackgroundRef.current || isAnyLocalDaemonOperationBusy()) return

    inFlightBackgroundRef.current = true
    try {
      const localMachines = await listLocalDaemonMachines()
      if (!mountedRef.current || isAnyLocalDaemonOperationBusy()) return

      if (localMachines.length === 0) {
        if (
          !current.onlineAccount
          || !accountId
          || autoPairAttemptedRef.current.has(accountId)
          || bootUnreadyAccountRef.current === accountId
        ) {
          return
        }
        const synced = await ensureAccountSynced(accountId)
        if (
          !mountedRef.current
          || !synced
          || !latestRef.current.onlineAccount
          || accountSyncRef.current.accountId !== accountId
          || isAnyLocalDaemonOperationBusy()
          || autoPairAttemptedRef.current.has(accountId)
        ) {
          return
        }
        await runUnifiedCmtAutoPair({
          accountId,
          isCancelled: () => !mountedRef.current,
          onEligibilityEvaluated: ({ pairInProgress }) => {
            if (!pairInProgress) autoPairAttemptedRef.current.add(accountId)
          },
          recordAutoPairResult: true,
          queryClient,
        })
        return
      }

      const now = Date.now()
      const candidates = latestRef.current.machines.filter((machine) => {
        if (machine.status === undefined || isPresenceOnline(machine.status)) return false
        if (isLocalAutoRestartSuppressed(machine.id) || isLocalMachineReconnecting(machine.id)) return false
        const local = findLocalMachineForAccount(localMachines, machine.id, accountId)
        if (!local || local.running || local.busy || !local.hasLaunchRecord) return false
        const tracker = attemptsRef.current.get(machine.id)
        return (
          !tracker
          || (tracker.attempts < AUTO_RESTART_MAX_ATTEMPTS && now - tracker.lastAttemptAt >= AUTO_RESTART_COOLDOWN_MS)
        )
      })
      if (candidates.length === 0) return

      capabilityRef.current ??= await fetchDaemonRuntimeCapability().catch(() => null)
      if (!mountedRef.current || !capabilityRef.current?.available || isAnyLocalDaemonOperationBusy()) return

      if (accountId && accountSyncRef.current.accountId === accountId) {
        await accountSyncRef.current.promise
        if (!mountedRef.current || isAnyLocalDaemonOperationBusy()) return
      }
      const syncedForRestart = getSyncedDesktopAccountSnapshot()
      if (!syncedForRestart || syncedForRestart.userId !== accountId) return

      for (const machine of candidates) {
        if (!mountedRef.current || !isDesktopLocalDaemonSupported() || isAnyLocalDaemonOperationBusy()) break
        if (isLocalAutoRestartSuppressed(machine.id) || isLocalMachineReconnecting(machine.id)) continue
        const prev = attemptsRef.current.get(machine.id)
        attemptsRef.current.set(machine.id, { attempts: (prev?.attempts ?? 0) + 1, lastAttemptAt: Date.now() })
        const finish = beginLocalMachineReconnect(machine.id)
        const result = await startLocalDaemon(machine.id, {
          expectedOwnerUserId: syncedForRestart.userId,
          authGeneration: syncedForRestart.authGeneration,
        })
        if (!mountedRef.current) {
          finish()
          break
        }
        if (result.alreadyRunning && !result.success) {
          if (prev) attemptsRef.current.set(machine.id, prev)
          else attemptsRef.current.delete(machine.id)
          finish()
          continue
        }
        if (result.success) {
          finish({ keepUntilOnlineMs: result.alreadyRunning ? 0 : LOCAL_RECONNECT_SETTLE_MS })
          void refreshLocalBridgeStatus()
        } else {
          finish()
        }
      }
    } finally {
      inFlightBackgroundRef.current = false
    }
  }, [accountId, ensureAccountSynced, queryClient])

  useEffect(() => {
    mountedRef.current = true
    const attempts = attemptsRef.current
    const prevStatuses = prevStatusRef.current
    if (!desktop || typeof window === "undefined") {
      return () => {
        mountedRef.current = false
        attempts.clear()
        prevStatuses.clear()
        capabilityRef.current = null
      }
    }
    if (accountId) {
      void ensureAccountSynced(accountId)
    } else {
      const clearPromise = Promise.resolve(syncDesktopActiveAccount(null))
        .then(() => true)
        .catch(() => false)
      accountSyncRef.current = { accountId: null, promise: clearPromise }
    }
    const onWake = () => {
      bootUnreadyAccountRef.current = null
      if (capabilityRef.current && !capabilityRef.current.available) capabilityRef.current = null
      void evaluateBackgroundAutoRestart()
    }
    const onOnline = () => {
      if (!isBrowserOffline()) {
        if (latestRef.current.nativePhase === "error") {
          bootUnreadyAccountRef.current = null
          setRevealedCheckKey(null)
          setLocalStageForAccount({ kind: "checking" })
          void retryDesktopRuntimeBootNative(false)
          setRetryNonce((value) => value + 1)
          return
        }
        if (latestRef.current.localOfflineError) {
          bootUnreadyAccountRef.current = null
          setRevealedCheckKey(null)
          setLocalStageForAccount({ kind: "checking" })
          setRetryNonce((value) => value + 1)
          return
        }
      }
      onWake()
    }
    window.addEventListener("focus", onWake)
    window.addEventListener("online", onOnline)
    return () => {
      mountedRef.current = false
      attempts.clear()
      prevStatuses.clear()
      capabilityRef.current = null
      window.removeEventListener("focus", onWake)
      window.removeEventListener("online", onOnline)
      const clearPromise = Promise.resolve(syncDesktopActiveAccount(null))
        .then(() => true)
        .catch(() => false)
      accountSyncRef.current = { accountId: null, promise: clearPromise }
    }
  }, [accountId, desktop, ensureAccountSynced, evaluateBackgroundAutoRestart, setLocalStageForAccount])

  const bootReady =
    !desktop
    || (nativeSnapshot.phase === "ready" && localStage.kind === "ready")
  const localOfflineError = localStage.kind === "error" && localStage.offline

  useEffect(() => {
    latestRef.current = {
      machines,
      machinesReady,
      onlineAccount,
      bootReady,
      localOfflineError,
      nativePhase: nativeSnapshot.phase,
    }
    if (!desktop) return
    for (const machine of machines) {
      const prevStatus = prevStatusRef.current.get(machine.id)
      if (isPresenceOnline(machine.status)) {
        attemptsRef.current.delete(machine.id)
        const recoveredFromOffline = prevStatus !== undefined && !isPresenceOnline(prevStatus)
        markLocalMachineOnline(machine.id, { clearSuppression: recoveredFromOffline })
      }
      prevStatusRef.current.set(machine.id, machine.status)
    }
    if (bootReady && machinesReady) void evaluateBackgroundAutoRestart()
  }, [
    bootReady,
    desktop,
    evaluateBackgroundAutoRestart,
    localOfflineError,
    machines,
    machinesReady,
    nativeSnapshot.phase,
    onlineAccount,
  ])

  const localRetryBypassCachedSlot =
    localStage.kind === "error" && localStage.retryBypassCachedSlot

  const onRetry = useCallback(() => {
    recordClientErrorBreadcrumb("boot:retry")
    reportDesktopBootClientError("Desktop runtime boot retry", {
      kind: "ui_retry",
      code: "ui_retry",
      force: true,
    })
    setRevealedCheckKey(null)
    setLocalStageForAccount({ kind: "checking" })
    // Only force cached slot & Node re-provisioning for runtime/launch errors; skip forced
    // re-download when retrying account-sync, offline, or network pair errors on a healthy runtime.
    if (nativeSnapshot.phase === "error" || localRetryBypassCachedSlot) {
      void retryDesktopRuntimeBootNative(true)
    }
    setRetryNonce((value) => value + 1)
  }, [localRetryBypassCachedSlot, nativeSnapshot.phase, setLocalStageForAccount])

  if (!desktop) {
    return {
      blocking: false,
      phase: "ready",
      downloadedBytes: 0,
      totalBytes: null,
      offline: false,
      errorMessage: null,
      checkingRevealed: false,
      startingStage: null,
      startingElapsedMs: 0,
      onRetry,
    }
  }

  // Native pre-warm phases take precedence while runtime is checking, downloading, verifying, or errored.
  if (
    nativeSnapshot.phase === "downloading"
    || nativeSnapshot.phase === "verifying"
    || nativeSnapshot.phase === "checking"
    || nativeSnapshot.phase === "error"
  ) {
    const offline = isBrowserOffline()
    return {
      blocking: true,
      phase: nativeSnapshot.phase,
      downloadedBytes: nativeSnapshot.downloadedBytes,
      totalBytes: nativeSnapshot.totalBytes,
      offline,
      errorMessage: offline ? OFFLINE_BOOT_ERROR_MESSAGE : nativeSnapshot.errorMessage,
      checkingRevealed,
      startingStage: null,
      startingElapsedMs: 0,
      onRetry,
    }
  }

  // Native runtime is ready; reflect local start / auto-pair readiness.
  if (localStage.kind === "ready") {
    return {
      blocking: false,
      phase: "ready",
      downloadedBytes: nativeSnapshot.downloadedBytes,
      totalBytes: nativeSnapshot.totalBytes,
      offline: false,
      errorMessage: null,
      checkingRevealed: false,
      startingStage: null,
      startingElapsedMs: 0,
      onRetry,
    }
  }

  const isError = localStage.kind === "error"
  return {
    blocking: true,
    phase: localStage.kind,
    downloadedBytes: nativeSnapshot.downloadedBytes,
    totalBytes: nativeSnapshot.totalBytes,
    offline: isError ? localStage.offline : false,
    errorMessage: isError ? localStage.message : null,
    checkingRevealed,
    startingStage: localStage.kind === "starting" ? localStage.stage : null,
    startingElapsedMs: localStage.kind === "starting" ? startingElapsedMs : 0,
    onRetry,
  }
}

function errorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim()
  if (error instanceof Error && error.message) return error.message
  return "Couldn't connect this computer."
}

function isAlreadyInProgressMessage(message: string): boolean {
  return /already in progress/i.test(message)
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

      const releaseOp = reserveLocalDaemonOperation()
      let finish: ((options?: { keepUntilOnlineMs?: number }) => void) | null = null
      try {
        const localMachines = await listLocalDaemonMachines()
        if (!findLocalMachineForAccount(localMachines, machineId, accountId)) return { status: "not_local" }
        if (getLocalDaemonStateSnapshot().reconnectingMachineIds.size > 0) {
          return { status: "already_in_progress" }
        }

        clearSuppressedLocalAutoRestart(machineId)
        const capability = await fetchDaemonRuntimeCapability().catch(() => null)
        if (!capability?.available) {
          return {
            status: "fallback",
            reason: capability?.reason ?? "Node.js 22.12+ and npm 10+ are required to reconnect.",
          }
        }

        const assert = source.tryCapture()
        if (!assert) return { status: "fallback" }

        if (accountId) {
          await syncDesktopActiveAccount(accountId)
          assert()
        }
        const synced = getSyncedDesktopAccountSnapshot()
        if (!synced || !synced.userId || (accountId && synced.userId !== accountId)) {
          return { status: "fallback", reason: "Active desktop account is required to reconnect." }
        }

        finish = beginLocalMachineReconnect(machineId)
        const token = origin.begin().token
        assert()
        const { tokenId } = await origin.request<{ tokenId: string }>(
          token,
          `/api/community/machines/${machineId}/reconnect`,
          { method: "POST", signal: assert.signal, assertActive: assert },
        )
        assert()
        const result = await tauriInvoke<{ success: boolean; message: string }>("daemon_pair", {
          machineKey: tokenId,
          machineId,
          expectedOwnerUserId: synced.userId,
          authGeneration: synced.authGeneration,
        })
        assert()
        if (!result.success) {
          finish()
          if (isAlreadyInProgressMessage(result.message)) return { status: "already_in_progress" }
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
        if (error instanceof Error && error.message === "MACHINE_LIMIT_REACHED") return { status: "limit_reached" }
        const reason = errorMessage(error)
        if (isAlreadyInProgressMessage(reason)) return { status: "already_in_progress" }
        toast.error(reason)
        return { status: "fallback", reason }
      } finally {
        releaseOp()
      }
    },
    [accountId, origin, source],
  )

  return { reconnectIfLocal }
}
