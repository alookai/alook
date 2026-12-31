import * as msg from "#paraglide/messages"
import type { BootIpcFailureReason } from "@alook/shared/client-errors"
import type { QueryClient } from "@tanstack/react-query"
import { webSdk } from "@/lib/alook-sdk"
import { ApiError, CommunityApiError, isAbortError, isApiErrorCode } from "@/lib/errors"
import { getAccountProtectionEnabled, getDesktopRole } from "@/lib/owner-auth/egress-stub"
import { communityKeys } from "@/lib/query-keys"
import {
  discoverLocalDaemonMachines,
  fetchDaemonAutoPairEligibility,
  isDesktopCoordinatorOutdated,
  pairLocalDaemon,
  recordAutoPairedLocalMachine,
  type LocalDaemonMachine,
} from "./desktop-local-daemon"
import type { DesktopBootReceiptTiming, DesktopRuntimeBootPhase, DesktopRuntimeBootSnapshot, DesktopRuntimeStartingStage } from "./desktop-runtime-boot"
import { isOutdatedNativeError } from "./native-error"
import {
  getLastLocalBridgeRefreshError,
  getSyncedDesktopAccountSnapshot,
  isLocalBridgeOutdated,
  refreshLocalBridgeStatus,
  type LocalBridgeRefreshError,
  type LocalBridgeStatus,
  type LocalBridgeUnavailableReason,
} from "./notifications/desktop-local-bridge"

const getOfflineBootErrorMessage = () => msg.community_onboarding_desktop_boot_offline()
const getGenericBootErrorMessage = () => msg.errors_view_recovery_check_connection()

export const DESKTOP_BOOT_STALL_STAGES = [
  "boot_listen",
  "boot_channel",
  "boot_status_poll",
  "boot_watchdog",
  "boot_retry",
  "native_boot",
  "account_sync",
  "local_discovery",
  "busy_recheck",
  "bridge_verify",
  "primary_verify",
  "deleted_cleanup",
  "start_local",
  "auto_pair",
  "local_boot",
] as const

export type DesktopBootStallStage = (typeof DESKTOP_BOOT_STALL_STAGES)[number]

export const DESKTOP_BOOT_PROBE_REASON_FALLBACK = "unknown_reason" as const

export const DESKTOP_BOOT_PROBE_REASON_MAP = {
  data_dir_unavailable: "data_dir_unavailable",
  daemons_dir_unreadable: "daemons_dir_unreadable",
  daemons_dir_unsafe: "daemons_dir_unsafe",
  daemons_dir_read_failed: "daemons_dir_read_failed",
  daemons_dir_entry_read_failed: "daemons_dir_entry_fail",
  credential_unreadable: "credential_unreadable",
  credential_corrupt: "credential_corrupt",
  credential_invalid: "credential_invalid",
  credential_mismatch: "credential_mismatch",
  legacy_key_unreadable: "legacy_key_unreadable",
  non_desktop: "non_desktop",
  discovery_unknown: "discovery_unknown",
  malformed_discovery_response: "malformed_discovery",
  ipc_error: "ipc_error",
  eligibility_unavailable: "eligibility_unavailable",
  native_discovery_unknown: "native_discovery_unknown",
  account_unsynced: "account_unsynced",
  account_mismatch: "account_mismatch",
  bridge_unavailable: "bridge_unavailable",
  bridge_no_active_account: "bridge_no_active_account",
  bridge_no_data_dir: "bridge_no_data_dir",
  bridge_pipe_not_found: "bridge_pipe_not_found",
  bridge_socket_not_found: "bridge_socket_not_found",
  bridge_account_changed: "bridge_account_changed",
  bridge_ipc_error: "bridge_ipc_error",
  bridge_refresh_error: "bridge_refresh_error",
  bridge_owner_mismatch: "bridge_owner_mismatch",
  bridge_machine_mismatch: "bridge_machine_mismatch",
  primary_verify_timeout: "primary_verify_timeout",
  primary_verify_aborted: "primary_verify_aborted",
  cleanup_rotated: "cleanup_rotated",
  unknown_liveness: "unknown_liveness",
  cleanup_partial_fail: "cleanup_partial_fail",
  cleanup_skipped_running: "cleanup_skipped_running",
  cleanup_unsupported: "cleanup_unsupported",
  cleanup_error: "cleanup_error",
  missing_paired_machine_id: "missing_paired_machine",
  corrupt_boot_snapshot: "corrupt_boot_snapshot",
  offline: "offline",
  native_error: "native_error",
  ipc_acl_denied: "ipc_acl_denied",
  ipc_command_not_found: "ipc_command_not_found",
  ipc_timeout: "ipc_timeout",
  ipc_unknown: "ipc_unknown",
  ipc_watchdog_timeout: "ipc_watchdog_timeout",
  ipc_poll_timeout: "ipc_poll_timeout",
  account_sync_failed: "account_sync_failed",
  machine_busy: "machine_busy",
  pair_in_flight: "pair_in_flight",
  coarse_lock: "coarse_lock",
  launch_lock: "launch_lock",
  replace_lock: "replace_lock",
  pid_unknown: "pid_unknown",
  pid_access_denied: "pid_access_denied",
  pid_file_corrupt: "pid_file_corrupt",
  pid_file_unreadable: "pid_file_unreadable",
  pid_probe_error: "pid_probe_error",
  account_sync_mismatch: "account_sync_mismatch",
  start_busy: "start_busy",
  start_failed: "start_failed",
  launch_error_or_timeout: "launch_error_or_timeout",
  pair_in_progress: "pair_in_progress",
  pair_submit_failed: "pair_submit_failed",
  pair_request_failed: "pair_request_failed",
  pair_timeout: "pair_timeout",
  unexpected_boot_error: "unexpected_boot_error",
  unknown_reason: "unknown_reason",
} as const

export type DesktopBootProbeReason =
  (typeof DESKTOP_BOOT_PROBE_REASON_MAP)[keyof typeof DESKTOP_BOOT_PROBE_REASON_MAP]

export interface DesktopBootBlockingState {
  probeReason: DesktopBootProbeReason
  stallStage: DesktopBootStallStage
}

export function normalizeDesktopBootProbeReason(
  raw: string | null | undefined,
): DesktopBootProbeReason {
  if (typeof raw !== "string") return DESKTOP_BOOT_PROBE_REASON_FALLBACK
  const key = raw.trim()
  if (Object.hasOwn(DESKTOP_BOOT_PROBE_REASON_MAP, key)) {
    return DESKTOP_BOOT_PROBE_REASON_MAP[key as keyof typeof DESKTOP_BOOT_PROBE_REASON_MAP]
  }
  return DESKTOP_BOOT_PROBE_REASON_FALLBACK
}

export function isTerminalPassThroughStage(stage: LocalBootStage): boolean {
  return (
    stage.kind === "connected"
    || stage.kind === "incompatible_shell"
    || stage.kind === "reconnect_required"
    || (stage.kind === "no_local_needed" && stage.reason !== "signed_out_or_non_desktop")
  )
}

export function pickBestOwnedLocalMachine(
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

export function buildDesktopBootRetryTelemetryState(params: {
  nativeIsError: boolean
  ipcFailureReason: BootIpcFailureReason | null
  nativeBlocking: DesktopBootBlockingState | null
  localBlocking: DesktopBootBlockingState | null
}): {
  ipcFailureReason?: BootIpcFailureReason
  probeReason?: DesktopBootProbeReason
  stallStage?: DesktopBootStallStage
} | undefined {
  const blocking = params.nativeIsError ? params.nativeBlocking : params.localBlocking
  const state = {
    ...(params.ipcFailureReason ? { ipcFailureReason: params.ipcFailureReason } : {}),
    ...(blocking
      ? { probeReason: blocking.probeReason, stallStage: blocking.stallStage }
      : {}),
  }
  return Object.keys(state).length > 0 ? state : undefined
}

export function formatDesktopBootRetryMessage(
  state?: {
    probeReason?: string | null
    ipcFailureReason?: string | null
  } | null,
): string {
  const reason = state?.probeReason || state?.ipcFailureReason
  return reason ? `Desktop runtime boot retry (${reason})` : "Desktop runtime boot retry"
}

export type LocalBootStage =
  | { kind: "pending"; step: "checking" }
  | { kind: "pending"; step: "starting"; stage: DesktopRuntimeStartingStage; startedAtMs: number }
  | { kind: "connected"; machineId: string }
  | { kind: "no_local_needed"; reason: "machine_limit_reached" | "pair_guard_blocked" | "signed_out_or_non_desktop" | "explicit_non_local" }
  | { kind: "reconnect_required"; machineId?: string; reason: "missing_launch_record" | "auth_rejected" }
  | { kind: "incompatible_shell" }
  | { kind: "discovery_unknown"; reason: string }
  | { kind: "error"; message: string; offline: boolean; reason?: string }

function isNonBlockingLocalBootStage(stage: LocalBootStage): boolean {
  return stage.kind === "connected" || stage.kind === "no_local_needed" || stage.kind === "reconnect_required" || stage.kind === "incompatible_shell"
}

export function makeOfflineBootErrorStage(): LocalBootStage {
  return { kind: "error", message: getOfflineBootErrorMessage(), offline: true }
}

export function makeGenericBootErrorStage(reason?: string): LocalBootStage {
  return {
    kind: "error",
    message: getGenericBootErrorMessage(),
    offline: false,
    ...(reason ? { reason } : {}),
  }
}

export interface DesktopRuntimeBootStateProjection {
  blocking: boolean; phase: DesktopRuntimeBootPhase; connectionOutcome: LocalBootStage
  downloadedBytes: number; totalBytes: number | null; offline: boolean; errorMessage: string | null
  checkingRevealed: boolean; startingStage: DesktopRuntimeStartingStage | null; startingElapsedMs: number
  onRetry: () => void
}

export function buildDesktopRuntimeBootState({
  desktop, nativeSnapshot, localStage, checkingRevealed, startingElapsedMs, onRetry,
}: {
  desktop: boolean; nativeSnapshot: DesktopRuntimeBootSnapshot; localStage: LocalBootStage
  checkingRevealed: boolean; startingElapsedMs: number; onRetry: () => void
}): DesktopRuntimeBootStateProjection {
  const base = {
    downloadedBytes: nativeSnapshot.downloadedBytes, totalBytes: nativeSnapshot.totalBytes,
    offline: false, errorMessage: null as string | null, checkingRevealed: false,
    startingStage: null as DesktopRuntimeStartingStage | null, startingElapsedMs: 0, onRetry,
  }
  if (!desktop) {
    return { ...base, downloadedBytes: 0, totalBytes: null, blocking: false, phase: "ready", connectionOutcome: { kind: "no_local_needed", reason: "signed_out_or_non_desktop" } }
  }
  if (localStage.kind === "connected" || localStage.kind === "incompatible_shell") {
    return { ...base, blocking: false, phase: "ready", connectionOutcome: localStage }
  }
  if (nativeSnapshot.phase === "downloading" || nativeSnapshot.phase === "verifying" || nativeSnapshot.phase === "checking" || nativeSnapshot.phase === "error") {
    const offline = isBrowserOffline()
    const errorMessage = offline ? getOfflineBootErrorMessage() : nativeSnapshot.errorMessage
    return {
      ...base, blocking: true, phase: nativeSnapshot.phase, offline, errorMessage, checkingRevealed,
      connectionOutcome: nativeSnapshot.phase === "error"
        ? { kind: "error", message: errorMessage ?? getGenericBootErrorMessage(), offline }
        : { kind: "pending", step: "checking" },
    }
  }
  if (isNonBlockingLocalBootStage(localStage)) {
    return { ...base, blocking: false, phase: "ready", connectionOutcome: localStage }
  }
  if (localStage.kind === "pending") {
    return {
      ...base, blocking: true, phase: localStage.step, connectionOutcome: localStage, checkingRevealed,
      startingStage: localStage.step === "starting" ? localStage.stage : null,
      startingElapsedMs: localStage.step === "starting" ? startingElapsedMs : 0,
    }
  }
  const isError = localStage.kind === "error"
  return {
    ...base, blocking: true, phase: "error", connectionOutcome: localStage, checkingRevealed,
    offline: isError ? localStage.offline : false,
    errorMessage: isError ? localStage.message : getGenericBootErrorMessage(),
  }
}

export type UnifiedCmtAutoPairOutcome =
  | { kind: "cancelled" }
  | { kind: "incompatible_shell" }
  | { kind: "discovery_unknown"; reason: string }
  | { kind: "pair_in_progress" }
  | { kind: "ineligible"; reason: "machine_limit_reached" | "pair_guard_blocked" | "explicit_non_local"; ownedMachineId?: string }
  | { kind: "paired"; machineId: string | null; bootTiming?: DesktopBootReceiptTiming }
  | { kind: "pair_failed"; message: string }
  | { kind: "request_failed" }

export function isExternalBridgeInstallSource(installSource: string | null | undefined): boolean {
  return installSource === "npm" || installSource === "external"
}

export function isEarlyBridgePassThroughInstallSource(installSource: string | null | undefined): boolean {
  return installSource == null || isExternalBridgeInstallSource(installSource)
}

export const LOCAL_BUSY_RECHECK_MAX_ATTEMPTS = 2
export const LOCAL_BUSY_RECHECK_DELAY_MS = 1_500
export const LOCAL_BRIDGE_VERIFY_RETRY_DELAYS_MS = [500, 1_000, 1_500, 2_000, 2_500] as const
export const MAX_BRIDGE_VERIFY_ELAPSED_MS = 10_000

export function makeInitialLocalBootStage(desktop: boolean): LocalBootStage {
  return desktop
    ? { kind: "pending", step: "checking" }
    : { kind: "no_local_needed", reason: "signed_out_or_non_desktop" }
}

const BRIDGE_UNAVAILABLE_REASON_TO_PROBE_REASON = {
  no_active_account: "bridge_no_active_account",
  no_data_dir: "bridge_no_data_dir",
  pipe_not_found: "bridge_pipe_not_found",
  socket_not_found: "bridge_socket_not_found",
  account_changed: "bridge_account_changed",
  ipc_error: "bridge_ipc_error",
} as const satisfies Record<LocalBridgeUnavailableReason, DesktopBootProbeReason>

type BridgeUnavailableSubReason =
  (typeof BRIDGE_UNAVAILABLE_REASON_TO_PROBE_REASON)[LocalBridgeUnavailableReason]

type BridgeVerifyFailureReason =
  | "bridge_refresh_error"
  | "bridge_unavailable"
  | BridgeUnavailableSubReason
  | "bridge_owner_mismatch"
  | "bridge_machine_mismatch"

export type LocalBridgeProbeOutcome =
  | {
      kind: "verified"
      bridge: { available: true; ownerUserId: string; machineId: string; installSource?: string | null }
    }
  | { kind: "outdated" }
  | { kind: "failed"; reason: BridgeVerifyFailureReason; retryable: boolean }

export function isBridgeVerifiedForMachine(
  bridge:
    | { available?: boolean; ownerUserId?: string | null; machineId?: string | null; installSource?: string | null }
    | null
    | undefined,
  accountId: string,
  expectedMachineId?: string | null,
): bridge is { available: true; ownerUserId: string; machineId: string; installSource?: string | null } {
  if (!bridge?.available || bridge.ownerUserId !== accountId || !bridge.machineId) return false
  return !expectedMachineId || bridge.machineId === expectedMachineId
}

export function classifyBridgeVerifyFailure(params: {
  bridge:
    | {
        available?: boolean
        ownerUserId?: string | null
        machineId?: string | null
        installSource?: string | null
        unavailableReason?: LocalBridgeUnavailableReason | string | null
      }
    | null
    | undefined
  accountId: string
  expectedMachineId?: string | null
  refreshError?: LocalBridgeRefreshError | "thrown" | null
}): Exclude<LocalBridgeProbeOutcome, { kind: "outdated" }> {
  if (params.refreshError) {
    return { kind: "failed", reason: "bridge_refresh_error", retryable: true }
  }
  if (isBridgeVerifiedForMachine(params.bridge, params.accountId, params.expectedMachineId)) {
    return { kind: "verified", bridge: params.bridge }
  }
  if (!params.bridge?.available) {
    const rawReason = typeof params.bridge?.unavailableReason === "string"
      ? params.bridge.unavailableReason.trim()
      : ""
    const reason: "bridge_unavailable" | BridgeUnavailableSubReason =
      rawReason && Object.hasOwn(BRIDGE_UNAVAILABLE_REASON_TO_PROBE_REASON, rawReason)
        ? BRIDGE_UNAVAILABLE_REASON_TO_PROBE_REASON[rawReason as LocalBridgeUnavailableReason]
        : "bridge_unavailable"
    return { kind: "failed", reason, retryable: true }
  }
  if (params.bridge.ownerUserId !== params.accountId) {
    return { kind: "failed", reason: "bridge_owner_mismatch", retryable: false }
  }
  return { kind: "failed", reason: "bridge_machine_mismatch", retryable: false }
}

async function probeLocalBridgeOnce(
  accountId: string,
  expectedMachineId?: string | null,
): Promise<LocalBridgeProbeOutcome> {
  let bridge: LocalBridgeStatus | null
  try {
    bridge = await refreshLocalBridgeStatus()
  } catch (error) {
    if (isOutdatedNativeError(error)) {
      return { kind: "outdated" }
    }
    return { kind: "failed", reason: "bridge_refresh_error", retryable: true }
  }
  if (isLocalBridgeOutdated()) {
    return { kind: "outdated" }
  }
  const refreshError = !bridge?.available ? getLastLocalBridgeRefreshError() : null
  return classifyBridgeVerifyFailure({ bridge, accountId, expectedMachineId, refreshError })
}

export type BridgeVerifyRecheckResult =
  | "done"
  | { kind: "rediscovered"; machines: readonly LocalDaemonMachine[]; nextAttempts: number }

export async function runBridgeVerifyRecheck(params: {
  accountId: string
  expectedMachineId: string
  stallStage: DesktopBootStallStage
  retryDelaysMs: readonly number[]
  maxTotalElapsedMs?: number
  initialAttempts?: number
  rediscoverOnRetry: boolean
  signal: AbortSignal
  isCancelled: () => boolean
  isShellIncompatible: () => boolean
  commitStage: (stage: LocalBootStage, blocking?: DesktopBootBlockingState) => void
  commitOfflineBootError: (stallStage: DesktopBootStallStage) => void
  commitDiscoveryUnknown: (
    reason: string,
    stallStage: DesktopBootStallStage,
    extraState?: { recoveryAttempt?: number; elapsedMs?: number },
  ) => void
}): Promise<BridgeVerifyRecheckResult> {
  const startedAt = Date.now()
  const maxTotalElapsedMs = params.maxTotalElapsedMs ?? MAX_BRIDGE_VERIFY_ELAPSED_MS
  let attempts = params.initialAttempts ?? 0
  const elapsedMs = () => Math.min(86_400_000, Math.max(0, Math.round(Date.now() - startedAt)))
  let probe = await probeLocalBridgeOnce(params.accountId, params.expectedMachineId)
  if (params.isCancelled()) return "done"

  while (true) {
    if (probe.kind === "verified") {
      params.commitStage({ kind: "connected", machineId: probe.bridge.machineId })
      return "done"
    }
    if (probe.kind === "outdated") {
      params.commitStage({ kind: "incompatible_shell" })
      return "done"
    }
    const elapsed = elapsedMs()
    const nextDelayMs = params.retryDelaysMs[attempts]
    if (
      !probe.retryable
      || nextDelayMs === undefined
      || elapsed >= maxTotalElapsedMs
      || elapsed + nextDelayMs > maxTotalElapsedMs
    ) {
      params.commitDiscoveryUnknown(probe.reason, params.stallStage, {
        recoveryAttempt: attempts,
        elapsedMs: elapsed,
      })
      return "done"
    }

    attempts += 1
    const waited = await waitForAbortableDelay(nextDelayMs, params.signal)
    if (!waited || params.isCancelled()) return "done"

    if (params.rediscoverOnRetry) {
      const [nextProbe, rediscovery] = await Promise.all([
        probeLocalBridgeOnce(params.accountId, params.expectedMachineId),
        discoverLocalDaemonMachines(),
      ])
      if (params.isCancelled()) return "done"
      if (nextProbe.kind === "verified") {
        params.commitStage({ kind: "connected", machineId: nextProbe.bridge.machineId })
        return "done"
      }
      if (nextProbe.kind === "outdated") {
        params.commitStage({ kind: "incompatible_shell" })
        return "done"
      }
      if (!nextProbe.retryable) {
        params.commitDiscoveryUnknown(nextProbe.reason, params.stallStage, {
          recoveryAttempt: attempts,
          elapsedMs: elapsedMs(),
        })
        return "done"
      }
      if (rediscovery.status === "unknown") {
        if (rediscovery.reason === "incompatible_shell" || params.isShellIncompatible()) {
          params.commitStage({ kind: "incompatible_shell" })
        } else if (isBrowserOffline()) {
          params.commitOfflineBootError(params.stallStage)
        } else {
          params.commitDiscoveryUnknown(rediscovery.reason, params.stallStage)
        }
        return "done"
      }
      const refreshedOwned = pickBestOwnedLocalMachine(rediscovery.machines, params.accountId)
      if (!refreshedOwned || refreshedOwned.machineId !== params.expectedMachineId || !refreshedOwned.running) {
        return { kind: "rediscovered", machines: rediscovery.machines, nextAttempts: attempts }
      }
      probe = nextProbe
      continue
    }

    probe = await probeLocalBridgeOnce(params.accountId, params.expectedMachineId)
    if (params.isCancelled()) return "done"
  }
}

function isConfirmedMachineNotFoundError(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 404) return false
  if ("code" in error && (error as { code?: unknown }).code === "MACHINE_NOT_FOUND") return true
  return error instanceof CommunityApiError && error.code === "not_found" && /machine not found/i.test(error.message)
}

export async function confirmLocalMachineDeletedOnPrimary(
  machineId: string,
  accountId: string,
  signal?: AbortSignal,
): Promise<"deleted" | "keep" | "aborted"> {
  if (isBrowserOffline()) return "keep"
  try {
    await webSdk.machines.get(machineId, {
      method: "GET",
      authenticationAccount: accountId,
      ...(signal ? { signal } : {}),
    })
    return "keep"
  } catch (error) {
    if (isAbortError(error)) return "aborted"
    return isConfirmedMachineNotFoundError(error) ? "deleted" : "keep"
  }
}

function isPairConflictError(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 409) return true
  if (typeof error === "object" && error !== null && "status" in error && (error as { status?: unknown }).status === 409) return true
  return isApiErrorCode(error, "MACHINE_LIMIT_REACHED")
}

export function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

export function withBootTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { onTimeout?.(); reject(new Error("BOOT_STEP_TIMEOUT")) }, timeoutMs)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

export function waitForAbortableDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve(true)
    }, delayMs)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

export async function runUnifiedCmtAutoPair({
  accountId, isCancelled, signal, onEligibilityEvaluated, onStarting, recordAutoPairResult, queryClient,
}: {
  accountId: string; isCancelled: () => boolean; signal?: AbortSignal
  onEligibilityEvaluated?: (context: { pairInProgress: boolean }) => void
  onStarting?: () => void; recordAutoPairResult?: boolean; queryClient?: QueryClient
}): Promise<UnifiedCmtAutoPairOutcome> {
  const eligibility = await fetchDaemonAutoPairEligibility().catch(() => null)
  if (isCancelled()) return { kind: "cancelled" }
  if (!eligibility) {
    return isDesktopCoordinatorOutdated() ? { kind: "incompatible_shell" } : { kind: "discovery_unknown", reason: "eligibility_unavailable" }
  }
  if (eligibility.discoveryUnknown) return { kind: "discovery_unknown", reason: "native_discovery_unknown" }
  const pairInProgress = Boolean(eligibility.pairInProgress)
  onEligibilityEvaluated?.({ pairInProgress })
  if (pairInProgress) return { kind: "pair_in_progress" }
  if (!eligibility.eligible || eligibility.pairGuardBlocked || eligibility.hasOwnedLocalMachine) {
    let ownedMachineId: string | undefined
    if (eligibility.hasOwnedLocalMachine && recordAutoPairResult) {
      const discovered = await discoverLocalDaemonMachines()
      const ownedMachine = discovered.status === "known" ? discovered.machines.find((m) => m.ownerUserId === accountId) : undefined
      if (!isCancelled() && ownedMachine) {
        ownedMachineId = ownedMachine.machineId
        recordAutoPairedLocalMachine(accountId, ownedMachine.machineId)
        if (queryClient) void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
      }
    }
    return {
      kind: "ineligible",
      reason: eligibility.pairGuardBlocked ? "pair_guard_blocked" : "explicit_non_local",
      ...(ownedMachineId ? { ownedMachineId } : {}),
    }
  }
  onStarting?.()
  try {
    const response = await webSdk.machines.pair<{ tokenId?: unknown }>({
      authenticationAccount: accountId,
      ...(signal ? { signal } : {}),
    })
    if (isCancelled()) return { kind: "cancelled" }
    const tokenId = typeof response?.tokenId === "string" ? response.tokenId.trim() : ""
    if (!tokenId.startsWith("cmt_")) return { kind: "request_failed" }
    const synced = getSyncedDesktopAccountSnapshot()
    if (!synced || synced.userId !== accountId) return { kind: "discovery_unknown", reason: "account_unsynced" }
    const paired = await pairLocalDaemon(tokenId, null, { expectedOwnerUserId: synced.userId, authGeneration: synced.authGeneration })
    if (isCancelled()) return { kind: "cancelled" }
    if (!paired.success) return paired.busy ? { kind: "pair_in_progress" } : { kind: "pair_failed", message: paired.message }
    const [refreshedDiscovery, refreshedBridge] = await Promise.all([
      discoverLocalDaemonMachines(),
      refreshLocalBridgeStatus().catch(() => null),
    ])
    if (isCancelled()) return { kind: "cancelled" }
    const refreshedMachines = refreshedDiscovery.status === "known" ? refreshedDiscovery.machines : []
    const pairedMachineId =
      paired.machineId
      || (refreshedBridge?.available && refreshedBridge.ownerUserId === accountId && refreshedBridge.machineId)
      || refreshedMachines.find((m) => m.ownerUserId === accountId)?.machineId
      || null
    if (recordAutoPairResult && pairedMachineId) recordAutoPairedLocalMachine(accountId, pairedMachineId)
    if (queryClient) void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
    return { kind: "paired", machineId: pairedMachineId, ...(paired.bootTiming ? { bootTiming: paired.bootTiming } : {}) }
  } catch (error) {
    if (isCancelled()) return { kind: "cancelled" }
    if (isAbortError(error)) return { kind: "discovery_unknown", reason: "account_mismatch" }
    if (isPairConflictError(error)) return { kind: "ineligible", reason: "machine_limit_reached" }
    return { kind: "request_failed" }
  }
}

export function maybeBootstrapConnectedMainDaemon(accountId: string): void {
  if (getAccountProtectionEnabled(accountId) !== true || getDesktopRole(accountId) !== "main_computer") return
  void import("@/lib/owner-auth/owner-signer")
    .then((mod) => mod.bootstrapLocalDaemonOwnerTrust(mod.resolveCurrentOwnerHandle(accountId)))
    .catch(() => {})
}
