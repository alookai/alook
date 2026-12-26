import type { QueryClient } from "@tanstack/react-query"
import { webSdk } from "@/lib/alook-sdk"
import { ApiError, CommunityApiError, isAbortError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { discoverLocalDaemonMachines, fetchDaemonAutoPairEligibility, isDesktopCoordinatorOutdated, pairLocalDaemon, recordAutoPairedLocalMachine } from "./desktop-local-daemon"
import type { DesktopBootReceiptTiming, DesktopRuntimeBootPhase, DesktopRuntimeBootSnapshot, DesktopRuntimeStartingStage } from "./desktop-runtime-boot"
import { getSyncedDesktopAccountSnapshot, refreshLocalBridgeStatus } from "./notifications/desktop-local-bridge"

const OFFLINE_BOOT_ERROR_MESSAGE = "You’re offline. Reconnect and try again."
const GENERIC_BOOT_ERROR_MESSAGE = "Check your connection and try again."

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
  return { kind: "error", message: OFFLINE_BOOT_ERROR_MESSAGE, offline: true }
}

export function makeGenericBootErrorStage(reason?: string): LocalBootStage {
  return {
    kind: "error",
    message: GENERIC_BOOT_ERROR_MESSAGE,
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
    const errorMessage = offline ? OFFLINE_BOOT_ERROR_MESSAGE : nativeSnapshot.errorMessage
    return {
      ...base, blocking: true, phase: nativeSnapshot.phase, offline, errorMessage, checkingRevealed,
      connectionOutcome: nativeSnapshot.phase === "error"
        ? { kind: "error", message: errorMessage ?? GENERIC_BOOT_ERROR_MESSAGE, offline }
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
    errorMessage: isError ? localStage.message : GENERIC_BOOT_ERROR_MESSAGE,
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

export function isBridgeVerifiedForMachine(
  bridge: { available?: boolean; ownerUserId?: string | null; machineId?: string | null; installSource?: string | null } | null | undefined,
  accountId: string,
  expectedMachineId?: string | null,
): bridge is { available: true; ownerUserId: string; machineId: string; installSource?: string | null } {
  if (!bridge?.available || bridge.ownerUserId !== accountId || !bridge.machineId) return false
  return !expectedMachineId || bridge.machineId === expectedMachineId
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
  return error instanceof Error && error.message === "MACHINE_LIMIT_REACHED"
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
