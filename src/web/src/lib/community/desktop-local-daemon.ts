import { isDesktop, isTauri, tauriInvoke } from "@alook/shared"
import {
  sanitizeDaemonStartupBootTiming,
  type DesktopBootReceiptTiming,
} from "./desktop-runtime-boot"
import { isOutdatedNativeError } from "./native-error"
import { getSyncedDesktopAccountSnapshot } from "./notifications/desktop-local-bridge"

export type DaemonRuntimeCapability = {
  available: boolean
  reason: string | null
  nodeVersion: string | null
}

export type LocalDaemonMachine = {
  machineId: string
  ownerUserId: string | null
  running: boolean
  busy: boolean
  hasLaunchRecord: boolean
}

export type LocalDaemonStartResult = {
  success: boolean
  alreadyRunning: boolean
  message: string
  bootTiming?: DesktopBootReceiptTiming
}

export type AutoPairEligibility = {
  eligible: boolean
  pairGuardBlocked: boolean
  pairInProgress?: boolean
  hasOwnedLocalMachine: boolean
  manualStopSuppressed: boolean
}

export type LocalDaemonStateSnapshot = {
  localMachines: readonly LocalDaemonMachine[]
  reconnectingMachineIds: ReadonlySet<string>
  autoPairedMachine: { accountId: string; machineId: string } | null
}

export const LOCAL_RECONNECT_SETTLE_MS = 15_000

const SUPPRESSED_STORAGE_PREFIX = "alook:desktop-auto-restart-suppressed:"
const EMPTY_MACHINES: readonly LocalDaemonMachine[] = Object.freeze([])

let outdatedBinary = false
let coordinatorOutdated = false
let localMachinesCache: readonly LocalDaemonMachine[] = EMPTY_MACHINES
let autoPairedMachineCache: { accountId: string; machineId: string } | null = null
let reconnectingIds = new Set<string>()
let suppressedIds = new Set<string>()
let reservedManualOps = 0
const settleTimers = new Map<string, ReturnType<typeof setTimeout>>()
const stateListeners = new Set<() => void>()

let stateSnapshot: LocalDaemonStateSnapshot = Object.freeze({
  localMachines: EMPTY_MACHINES,
  reconnectingMachineIds: new Set<string>(),
  autoPairedMachine: null,
})

function emitState(): void {
  stateSnapshot = Object.freeze({
    localMachines: localMachinesCache,
    reconnectingMachineIds: new Set(reconnectingIds),
    autoPairedMachine: autoPairedMachineCache,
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

function readSuppressedStorage(machineId: string): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(`${SUPPRESSED_STORAGE_PREFIX}${machineId}`) === "1"
  } catch {
    return false
  }
}

function writeSuppressedStorage(machineId: string, suppressed: boolean): void {
  try {
    if (typeof localStorage === "undefined") return
    const key = `${SUPPRESSED_STORAGE_PREFIX}${machineId}`
    if (suppressed) localStorage.setItem(key, "1")
    else localStorage.removeItem(key)
  } catch {}
}

export function isDesktopLocalDaemonSupported(): boolean {
  return isTauri() && isDesktop() && !outdatedBinary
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

function normalizeLocalMachine(raw: unknown): LocalDaemonMachine | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const machineId = typeof r.machineId === "string" ? r.machineId.trim() : ""
  if (!machineId) return null
  const ownerUserId = typeof r.ownerUserId === "string" && r.ownerUserId.trim() ? r.ownerUserId.trim() : null
  return {
    machineId,
    ownerUserId,
    running: r.running === true,
    busy: r.busy === true,
    hasLaunchRecord: r.hasLaunchRecord === true,
  }
}

function localMachinesEqual(a: readonly LocalDaemonMachine[], b: readonly LocalDaemonMachine[]): boolean {
  return a.length === b.length && a.every((item, i) => {
    const other = b[i]!
    return item.machineId === other.machineId
      && item.ownerUserId === other.ownerUserId
      && item.running === other.running
      && item.busy === other.busy
      && item.hasLaunchRecord === other.hasLaunchRecord
  })
}

export function fetchDaemonRuntimeCapability(): Promise<DaemonRuntimeCapability> {
  return tauriInvoke<DaemonRuntimeCapability>("daemon_runtime_capability")
}

export async function listLocalDaemonMachines(): Promise<readonly LocalDaemonMachine[]> {
  if (!isDesktopLocalDaemonSupported()) return EMPTY_MACHINES
  try {
    const raw = await tauriInvoke<unknown[]>("daemon_local_machines")
    const parsed = Array.isArray(raw)
      ? raw.map(normalizeLocalMachine).filter((item): item is LocalDaemonMachine => item !== null)
      : []
    const next: readonly LocalDaemonMachine[] = parsed.length > 0 ? Object.freeze(parsed) : EMPTY_MACHINES
    if (!localMachinesEqual(localMachinesCache, next)) {
      localMachinesCache = next
      emitState()
    }
    return next
  } catch (error) {
    if (isOutdatedNativeError(error)) outdatedBinary = true
    if (localMachinesCache.length > 0) {
      localMachinesCache = EMPTY_MACHINES
      emitState()
    }
    return EMPTY_MACHINES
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

export async function startLocalDaemon(
  machineId: string,
  ownerContext?: DesktopDaemonOwnerContext,
): Promise<LocalDaemonStartResult> {
  if (!isDesktopLocalDaemonSupported()) {
    return { success: false, alreadyRunning: false, message: "Local reconnection is unavailable on this client." }
  }
  try {
    const result = await tauriInvoke<{
      success?: unknown
      alreadyRunning?: unknown
      message?: unknown
      bootTiming?: unknown
    }>(
      "daemon_start_local",
      {
        machineId,
        ...resolveOwnerInvocationArgs(ownerContext),
      },
    )
    const bootTiming = sanitizeDaemonStartupBootTiming(result?.bootTiming)
    return {
      success: result?.success === true,
      alreadyRunning: result?.alreadyRunning === true,
      message: typeof result?.message === "string" ? result.message : "",
      ...(bootTiming ? { bootTiming } : {}),
    }
  } catch (error) {
    if (isOutdatedNativeError(error)) outdatedBinary = true
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "Couldn't reconnect this computer."
    return { success: false, alreadyRunning: false, message }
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
): Promise<{ success: boolean; message: string; machineId: string | null; bootTiming?: DesktopBootReceiptTiming }> {
  if (!isDesktopLocalDaemonSupported()) {
    return { success: false, message: "Local pairing is unavailable on this client.", machineId: null }
  }
  const trimmedKey = machineKey.trim()
  if (!trimmedKey.startsWith("cmt_") && !trimmedKey.startsWith("cmk_")) {
    return { success: false, message: "Invalid pairing token.", machineId: null }
  }
  try {
    const result = await tauriInvoke<{
      success?: unknown
      message?: unknown
      machineId?: unknown
      bootTiming?: unknown
    }>("daemon_pair", {
      machineKey: trimmedKey,
      machineId,
      ...resolveOwnerInvocationArgs(ownerContext),
    })
    const pairedMachineId =
      typeof result?.machineId === "string" && result.machineId.trim().length > 0
        ? result.machineId.trim()
        : null
    const bootTiming = sanitizeDaemonStartupBootTiming(result?.bootTiming)
    return {
      success: result?.success === true,
      message: typeof result?.message === "string" ? result.message : "",
      machineId: pairedMachineId,
      ...(bootTiming ? { bootTiming } : {}),
    }
  } catch (error) {
    if (isOutdatedNativeError(error)) outdatedBinary = true
    return {
      success: false,
      message: error instanceof Error ? error.message : typeof error === "string" ? error : "",
      machineId: null,
    }
  }
}

export const isLocalMachineReconnecting = (machineId: string): boolean => reconnectingIds.has(machineId)
export const isAnyLocalDaemonOperationBusy = (): boolean => reservedManualOps > 0 || reconnectingIds.size > 0

export function reserveLocalDaemonOperation(): () => void {
  reservedManualOps += 1
  let released = false
  return () => {
    if (released) return
    released = true
    reservedManualOps = Math.max(0, reservedManualOps - 1)
  }
}

export function isLocalAutoRestartSuppressed(machineId: string): boolean {
  return suppressedIds.has(machineId) || readSuppressedStorage(machineId)
}

export function clearSuppressedLocalAutoRestart(machineId: string): void {
  suppressedIds.delete(machineId)
  writeSuppressedStorage(machineId, false)
}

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

export function markLocalMachineOnline(machineId: string, options?: { clearSuppression?: boolean }): void {
  clearSettleTimer(machineId)
  if (options?.clearSuppression) clearSuppressedLocalAutoRestart(machineId)
  if (reconnectingIds.delete(machineId)) emitState()
}

export function suppressLocalAutoRestart(machineId: string): void {
  clearSettleTimer(machineId)
  suppressedIds.add(machineId)
  writeSuppressedStorage(machineId, true)
  if (reconnectingIds.delete(machineId)) emitState()
}

export function recordAutoPairedLocalMachine(accountId: string, machineId: string | null): void {
  const trimmedAccount = accountId.trim()
  const trimmedMachine = typeof machineId === "string" ? machineId.trim() : ""
  const next =
    trimmedAccount && trimmedMachine
      ? Object.freeze({ accountId: trimmedAccount, machineId: trimmedMachine })
      : null
  if (
    autoPairedMachineCache?.accountId === next?.accountId
    && autoPairedMachineCache?.machineId === next?.machineId
  ) {
    return
  }
  autoPairedMachineCache = next
  emitState()
}

export function getAutoPairedMachineIdForAccount(accountId: string): string | null {
  const trimmedAccount = accountId.trim()
  if (!trimmedAccount || autoPairedMachineCache?.accountId !== trimmedAccount) return null
  return autoPairedMachineCache.machineId
}

export function resetDesktopLocalDaemonForTest(): void {
  for (const timer of settleTimers.values()) clearTimeout(timer)
  settleTimers.clear()
  try {
    if (typeof localStorage !== "undefined") {
      const toRemove: string[] = []
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i)
        if (key?.startsWith(SUPPRESSED_STORAGE_PREFIX)) toRemove.push(key)
      }
      for (const key of toRemove) localStorage.removeItem(key)
    }
  } catch {}
  outdatedBinary = false
  coordinatorOutdated = false
  reservedManualOps = 0
  localMachinesCache = EMPTY_MACHINES
  autoPairedMachineCache = null
  reconnectingIds = new Set<string>()
  suppressedIds = new Set<string>()
  emitState()
}
