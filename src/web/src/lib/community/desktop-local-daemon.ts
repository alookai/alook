import * as msg from "#paraglide/messages"
import { isDesktop, isTauri, tauriInvoke } from "@alook/shared"
import {
  sanitizeDaemonStartupBootTiming,
  type DesktopBootReceiptTiming,
} from "./desktop-runtime-boot"
import { isOutdatedNativeError, parseTauriCommandError } from "./native-error"
import { formatTauriCommandErrorCode } from "./native-error-messages"
import { getSyncedDesktopAccountSnapshot } from "./notifications/desktop-local-bridge"

export type DaemonRuntimeCapability = {
  available: boolean
  reason: string | null
  nodeVersion: string | null
}

type DeletedLocalMachineCleanupOutcome =
  | "cleaned"
  | "partial_fail"
  | "rotated"
  | "unknown_liveness"
  | "skipped_running"
  | "unsupported"
  | "error"

export type LocalDaemonBusyReason =
  | "pair_in_flight"
  | "coarse_lock"
  | "launch_lock"
  | "replace_lock"
  | "pid_unknown"
  | "pid_access_denied"
  | "pid_file_corrupt"
  | "pid_file_unreadable"
  | "pid_probe_error"

export type LocalDaemonMachine = {
  machineId: string
  ownerUserId: string | null
  running: boolean
  busy: boolean
  busyReason?: LocalDaemonBusyReason | null
  hasLaunchRecord: boolean
  installSource?: "external" | "managed" | null
}

export type LocalDaemonDiscoveryResult =
  | { status: "known"; machines: readonly LocalDaemonMachine[] }
  | { status: "unknown"; reason: string }

type LocalDaemonStartStatus = "started" | "already_running" | "busy" | "failed"
type LocalDaemonPairStatus = "started" | "busy" | "cancelled" | "failed"

export type LocalDaemonStartResult = {
  status: LocalDaemonStartStatus
  success: boolean
  alreadyRunning: boolean
  busy: boolean
  message: string
  errorCode?: string
  bootTiming?: DesktopBootReceiptTiming
}

export type LocalDaemonPairResult = {
  status: LocalDaemonPairStatus
  success: boolean
  busy: boolean
  message: string
  errorCode?: string
  machineId: string | null
  bootTiming?: DesktopBootReceiptTiming
}

export type AutoPairEligibility = {
  eligible: boolean
  pairGuardBlocked: boolean
  pairInProgress?: boolean
  hasOwnedLocalMachine: boolean
  discoveryUnknown?: boolean
}

export type LocalDaemonStateSnapshot = {
  localMachines: readonly LocalDaemonMachine[]
  reconnectingMachineIds: ReadonlySet<string>
  autoPairedMachine: { accountId: string; machineId: string } | null
  autoPairGuardBlockedAccountId: string | null
}

export const LOCAL_RECONNECT_SETTLE_MS = 15_000

const EMPTY_MACHINES: readonly LocalDaemonMachine[] = Object.freeze([])

let outdatedBinary = false
let coordinatorOutdated = false
let cleanupOutdated = false
let localMachinesCache: readonly LocalDaemonMachine[] = EMPTY_MACHINES
let autoPairedMachineCache: { accountId: string; machineId: string } | null = null
let autoPairGuardBlockedAccountIdCache: string | null = null
let reconnectingIds = new Set<string>()
const settleTimers = new Map<string, ReturnType<typeof setTimeout>>()
const stateListeners = new Set<() => void>()

let stateSnapshot: LocalDaemonStateSnapshot = Object.freeze({
  localMachines: EMPTY_MACHINES,
  reconnectingMachineIds: new Set<string>(),
  autoPairedMachine: null,
  autoPairGuardBlockedAccountId: null,
})

function emitState(): void {
  stateSnapshot = Object.freeze({
    localMachines: localMachinesCache,
    reconnectingMachineIds: new Set(reconnectingIds),
    autoPairedMachine: autoPairedMachineCache,
    autoPairGuardBlockedAccountId: autoPairGuardBlockedAccountIdCache,
  })
  for (const listener of stateListeners) listener()
}

function clearSettleTimer(machineId: string): void {
  const timer = settleTimers.get(machineId)
  if (timer !== undefined) {
    clearTimeout(timer)
    settleTimers.delete(machineId)
  }
}

export function isDesktopLocalDaemonSupported(): boolean {
  return isTauri() && isDesktop() && !outdatedBinary
}

export function isDesktopCoordinatorOutdated(): boolean {
  return coordinatorOutdated || outdatedBinary
}

export function subscribeLocalDaemonState(listener: () => void): () => void {
  stateListeners.add(listener)
  return () => { stateListeners.delete(listener) }
}

export function getLocalDaemonStateSnapshot(): LocalDaemonStateSnapshot {
  return stateSnapshot
}

export function findLocalMachineForAccount(
  machines: readonly LocalDaemonMachine[],
  machineId: string,
  accountId?: string | null,
): LocalDaemonMachine | null {
  return machines.find(
    (entry) => entry.machineId === machineId && (!entry.ownerUserId || !accountId || entry.ownerUserId === accountId),
  ) ?? null
}

function normalizeInstallSource(raw: unknown): "external" | "managed" | null {
  if (raw === "external" || raw === "npm") return "external"
  if (raw === "managed" || raw === "managed-slot") return "managed"
  return null
}

function normalizeBusyReason(raw: unknown): LocalDaemonBusyReason | null {
  if (
    raw === "pair_in_flight"
    || raw === "coarse_lock"
    || raw === "launch_lock"
    || raw === "replace_lock"
    || raw === "pid_unknown"
    || raw === "pid_access_denied"
    || raw === "pid_file_corrupt"
    || raw === "pid_file_unreadable"
    || raw === "pid_probe_error"
  ) {
    return raw
  }
  return null
}

function normalizeLocalMachine(raw: unknown): LocalDaemonMachine | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const machineId = typeof r.machineId === "string" ? r.machineId.trim() : ""
  if (!machineId) return null
  const ownerUserId = typeof r.ownerUserId === "string" && r.ownerUserId.trim() ? r.ownerUserId.trim() : null
  const installSource = normalizeInstallSource(r.installSource)
  const busyReason = normalizeBusyReason(r.busyReason)
  return {
    machineId,
    ownerUserId,
    running: r.running === true,
    busy: r.busy === true,
    ...(busyReason ? { busyReason } : {}),
    hasLaunchRecord: r.hasLaunchRecord === true,
    ...(installSource ? { installSource } : {}),
  }
}

function localMachinesEqual(a: readonly LocalDaemonMachine[], b: readonly LocalDaemonMachine[]): boolean {
  return a.length === b.length && a.every((item, i) => {
    const other = b[i]!
    return item.machineId === other.machineId
      && item.ownerUserId === other.ownerUserId
      && item.running === other.running
      && item.busy === other.busy
      && (item.busyReason ?? null) === (other.busyReason ?? null)
      && item.hasLaunchRecord === other.hasLaunchRecord
      && (item.installSource ?? null) === (other.installSource ?? null)
  })
}

export function fetchDaemonRuntimeCapability(): Promise<DaemonRuntimeCapability> {
  return tauriInvoke<DaemonRuntimeCapability>("daemon_runtime_capability")
}

function updateLocalMachinesCache(next: readonly LocalDaemonMachine[]): void {
  if (!localMachinesEqual(localMachinesCache, next)) {
    localMachinesCache = next
    emitState()
  }
}

export async function discoverLocalDaemonMachines(): Promise<LocalDaemonDiscoveryResult> {
  if (!isDesktopLocalDaemonSupported()) {
    return { status: "unknown", reason: outdatedBinary ? "incompatible_shell" : "non_desktop" }
  }
  try {
    const raw = await tauriInvoke<unknown>("daemon_local_machines")
    if (Array.isArray(raw)) {
      const parsed = raw
        .map(normalizeLocalMachine)
        .filter((item): item is LocalDaemonMachine => item !== null)
      const next: readonly LocalDaemonMachine[] = parsed.length > 0 ? Object.freeze(parsed) : EMPTY_MACHINES
      updateLocalMachinesCache(next)
      return { status: "known", machines: next }
    }
    if (raw && typeof raw === "object") {
      const envelope = raw as { status?: unknown; machines?: unknown; reason?: unknown }
      if (envelope.status === "known" && Array.isArray(envelope.machines)) {
        const parsed = envelope.machines
          .map(normalizeLocalMachine)
          .filter((item): item is LocalDaemonMachine => item !== null)
        const next: readonly LocalDaemonMachine[] = parsed.length > 0 ? Object.freeze(parsed) : EMPTY_MACHINES
        updateLocalMachinesCache(next)
        return { status: "known", machines: next }
      }
      if (envelope.status === "unknown") {
        const reason = typeof envelope.reason === "string" && envelope.reason.trim()
          ? envelope.reason.trim()
          : "discovery_unknown"
        return { status: "unknown", reason }
      }
    }
    return { status: "unknown", reason: "malformed_discovery_response" }
  } catch (error) {
    if (isOutdatedNativeError(error)) {
      outdatedBinary = true
      return { status: "unknown", reason: "incompatible_shell" }
    }
    return { status: "unknown", reason: "ipc_error" }
  }
}

type DesktopDaemonOwnerContext = {
  expectedOwnerUserId?: string | null
  authGeneration?: number | null
}

function resolveOwnerInvocationArgs(context?: DesktopDaemonOwnerContext): {
  expectedOwnerUserId: string | null
  authGeneration: number | null
} {
  const synced = getSyncedDesktopAccountSnapshot()
  return {
    expectedOwnerUserId:
      context?.expectedOwnerUserId !== undefined
        ? context.expectedOwnerUserId
        : (synced?.userId ?? null),
    authGeneration:
      context?.authGeneration !== undefined
        ? context.authGeneration
        : (synced?.authGeneration ?? null),
  }
}

type RawDaemonCmdResult = {
  status?: unknown; success?: unknown; alreadyRunning?: unknown; busy?: unknown;
  message?: unknown; errorCode?: unknown; machineId?: unknown; bootTiming?: unknown;
}

function parseDaemonCmdMeta(result: RawDaemonCmdResult | undefined) {
  const bootTiming = sanitizeDaemonStartupBootTiming(result?.bootTiming)
  const errorCode = typeof result?.errorCode === "string" && result.errorCode.trim()
    ? result.errorCode.trim()
    : undefined
  const rawMessage = typeof result?.message === "string" ? result.message : ""
  const localized = formatTauriCommandErrorCode(errorCode)
  return {
    message: localized ?? rawMessage,
    ...(errorCode ? { errorCode } : {}),
    ...(bootTiming ? { bootTiming } : {}),
  }
}

export async function startLocalDaemon(
  machineId: string,
  ownerContext?: DesktopDaemonOwnerContext,
): Promise<LocalDaemonStartResult> {
  if (!isDesktopLocalDaemonSupported()) {
    return {
      status: "failed",
      success: false,
      alreadyRunning: false,
      busy: false,
      message: msg.community_onboarding_desktop_local_reconnect_unavailable(),
    }
  }
  try {
    const result = await tauriInvoke<RawDaemonCmdResult>("daemon_start_local", { machineId, ...resolveOwnerInvocationArgs(ownerContext) })
    const raw = result?.status
    const status: LocalDaemonStartStatus = raw === "started" || raw === "already_running" || raw === "busy" || raw === "failed"
      ? raw
      : result?.busy === true || (result?.success !== true && result?.alreadyRunning === true && result?.busy === undefined)
        ? "busy"
        : result?.alreadyRunning === true ? "already_running" : result?.success === true ? "started" : "failed"
    return { status, success: status === "started" || status === "already_running", alreadyRunning: status === "already_running", busy: status === "busy", ...parseDaemonCmdMeta(result) }
  } catch (error) {
    if (isOutdatedNativeError(error)) outdatedBinary = true
    const parsed = parseTauriCommandError(error)
    const localized = formatTauriCommandErrorCode(parsed.code)
    const message = localized ?? (parsed.message || msg.community_onboarding_desktop_local_reconnect_failed())
    return {
      status: "failed",
      success: false,
      alreadyRunning: false,
      busy: false,
      message,
      ...(parsed.code ? { errorCode: parsed.code } : {}),
    }
  }
}

export async function findOwnedLocalMachine(
  machineId: string,
  accountId?: string | null,
): Promise<LocalDaemonMachine | null> {
  if (!isDesktopLocalDaemonSupported()) return null
  const cached = findLocalMachineForAccount(localMachinesCache, machineId, accountId)
  if (cached && (!accountId || cached.ownerUserId === accountId)) {
    return cached
  }
  const fresh = await discoverLocalDaemonMachines()
  if (fresh.status !== "known") return null
  const matched = findLocalMachineForAccount(fresh.machines, machineId, accountId)
  return matched && (!accountId || matched.ownerUserId === accountId) ? matched : null
}

export async function cleanupDeletedLocalMachine(
  machineId: string,
  ownerContext?: DesktopDaemonOwnerContext,
): Promise<{ outcome: DeletedLocalMachineCleanupOutcome }> {
  if (!isDesktopLocalDaemonSupported() || cleanupOutdated) {
    return { outcome: "unsupported" }
  }
  clearSettleTimer(machineId)
  if (reconnectingIds.delete(machineId)) emitState()
  try {
    const result = await tauriInvoke<{ outcome?: unknown }>(
      "daemon_cleanup_deleted_local_machine",
      {
        machineId,
        ...resolveOwnerInvocationArgs(ownerContext),
      },
    )
    const raw = result?.outcome
    if (
      raw === "cleaned"
      || raw === "partial_fail"
      || raw === "rotated"
      || raw === "unknown_liveness"
      || raw === "skipped_running"
    ) {
      if (raw === "cleaned") {
        const next = localMachinesCache.filter((m) => m.machineId !== machineId)
        updateLocalMachinesCache(next.length > 0 ? Object.freeze(next) : EMPTY_MACHINES)
      }
      return { outcome: raw }
    }
    return { outcome: "error" }
  } catch (error) {
    if (isOutdatedNativeError(error)) {
      cleanupOutdated = true
      return { outcome: "unsupported" }
    }
    return { outcome: "error" }
  }
}

export async function fetchDaemonAutoPairEligibility(): Promise<AutoPairEligibility | null> {
  if (!isDesktopLocalDaemonSupported() || coordinatorOutdated) return null
  try {
    return await tauriInvoke<AutoPairEligibility>("daemon_auto_pair_eligibility")
  } catch (error) {
    if (isOutdatedNativeError(error)) coordinatorOutdated = true
    return null
  }
}

export async function pairLocalDaemon(
  machineKey: string,
  machineId: string | null = null,
  ownerContext?: DesktopDaemonOwnerContext,
): Promise<LocalDaemonPairResult> {
  if (!isDesktopLocalDaemonSupported()) {
    return {
      status: "failed",
      success: false,
      busy: false,
      message: msg.community_onboarding_desktop_local_pair_unavailable(),
      machineId: null,
    }
  }
  const trimmedKey = machineKey.trim()
  if (!trimmedKey.startsWith("cmt_") && !trimmedKey.startsWith("cmk_")) {
    return {
      status: "failed",
      success: false,
      busy: false,
      message: msg.community_onboarding_desktop_invalid_pair_token(),
      machineId: null,
    }
  }
  try {
    const ownerArgs = resolveOwnerInvocationArgs(ownerContext)
    const result = await tauriInvoke<RawDaemonCmdResult>("daemon_pair", {
      machineKey: trimmedKey,
      machineId,
      ...(ownerArgs.expectedOwnerUserId !== null ? { expectedOwnerUserId: ownerArgs.expectedOwnerUserId } : {}),
      ...(ownerArgs.authGeneration !== null ? { authGeneration: ownerArgs.authGeneration } : {}),
    })
    const pairedMachineId = typeof result?.machineId === "string" && result.machineId.trim() ? result.machineId.trim() : null
    const raw = result?.status
    const status: LocalDaemonPairStatus = raw === "started" || raw === "busy" || raw === "cancelled" || raw === "failed"
      ? raw
      : result?.busy === true ? "busy" : result?.success === true ? "started" : "failed"
    return { status, success: status === "started", busy: status === "busy", machineId: pairedMachineId, ...parseDaemonCmdMeta(result) }
  } catch (error) {
    if (isOutdatedNativeError(error)) outdatedBinary = true
    const parsed = parseTauriCommandError(error)
    const localized = formatTauriCommandErrorCode(parsed.code)
    return {
      status: "failed",
      success: false,
      busy: false,
      message: localized ?? parsed.message,
      ...(parsed.code ? { errorCode: parsed.code } : {}),
      machineId: null,
    }
  }
}

export const isLocalMachineReconnecting = (machineId: string): boolean => reconnectingIds.has(machineId)

export function beginLocalMachineReconnect(
  machineId: string,
): (options?: { keepUntilOnlineMs?: number }) => void {
  clearSettleTimer(machineId)
  if (!reconnectingIds.has(machineId)) {
    reconnectingIds.add(machineId)
    emitState()
  }
  let finished = false
  return (options?: { keepUntilOnlineMs?: number }) => {
    if (finished) return
    finished = true
    clearSettleTimer(machineId)
    const keepMs = options?.keepUntilOnlineMs ?? 0
    if (keepMs > 0) {
      settleTimers.set(machineId, setTimeout(() => {
        settleTimers.delete(machineId)
        if (reconnectingIds.delete(machineId)) emitState()
      }, keepMs))
      return
    }
    if (reconnectingIds.delete(machineId)) emitState()
  }
}

export function markLocalMachineOnline(machineId: string): void {
  clearSettleTimer(machineId)
  if (reconnectingIds.delete(machineId)) emitState()
}

export function recordAutoPairedLocalMachine(accountId: string, machineId: string | null): void {
  const trimmedAccount = accountId.trim()
  const trimmedMachine = typeof machineId === "string" ? machineId.trim() : ""
  const next =
    trimmedAccount && trimmedMachine
      ? Object.freeze({ accountId: trimmedAccount, machineId: trimmedMachine })
      : null
  const nextGuardBlocked =
    next && autoPairGuardBlockedAccountIdCache === next.accountId
      ? null
      : autoPairGuardBlockedAccountIdCache
  if (
    autoPairedMachineCache?.accountId === next?.accountId
    && autoPairedMachineCache?.machineId === next?.machineId
    && autoPairGuardBlockedAccountIdCache === nextGuardBlocked
  ) {
    return
  }
  autoPairedMachineCache = next
  autoPairGuardBlockedAccountIdCache = nextGuardBlocked
  emitState()
}

export function recordAutoPairGuardBlocked(accountId: string | null): void {
  const trimmed = typeof accountId === "string" ? accountId.trim() : ""
  const next = trimmed || null
  if (autoPairGuardBlockedAccountIdCache === next) return
  autoPairGuardBlockedAccountIdCache = next
  emitState()
}

export function getAutoPairedMachineIdForAccount(
  accountId: string,
  snapshot: LocalDaemonStateSnapshot = stateSnapshot,
): string | null {
  const trimmedAccount = accountId.trim()
  if (!trimmedAccount || snapshot.autoPairedMachine?.accountId !== trimmedAccount) return null
  return snapshot.autoPairedMachine.machineId
}

export function resetDesktopLocalDaemonForTest(): void {
  for (const timer of settleTimers.values()) clearTimeout(timer)
  settleTimers.clear()
  outdatedBinary = false
  coordinatorOutdated = false
  cleanupOutdated = false
  localMachinesCache = EMPTY_MACHINES
  autoPairedMachineCache = null
  autoPairGuardBlockedAccountIdCache = null
  reconnectingIds = new Set<string>()
  emitState()
}
