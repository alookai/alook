import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import type { DaemonRuntimeCapability } from "@/hooks/community/use-desktop-machine-pair"
import { isOutdatedNativeError } from "./native-error"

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
}

export type LocalDaemonStateSnapshot = {
  localMachines: readonly LocalDaemonMachine[]
  reconnectingMachineIds: ReadonlySet<string>
}

export const LOCAL_RECONNECT_SETTLE_MS = 15_000

const EMPTY_MACHINES: readonly LocalDaemonMachine[] = Object.freeze([])

let outdatedBinary = false
let localMachinesCache: readonly LocalDaemonMachine[] = EMPTY_MACHINES
let reconnectingIds = new Set<string>()
let suppressedIds = new Set<string>()
const settleTimers = new Map<string, ReturnType<typeof setTimeout>>()
const stateListeners = new Set<() => void>()

let stateSnapshot: LocalDaemonStateSnapshot = Object.freeze({
  localMachines: EMPTY_MACHINES,
  reconnectingMachineIds: new Set<string>(),
})

function emitState(): void {
  stateSnapshot = Object.freeze({
    localMachines: localMachinesCache,
    reconnectingMachineIds: new Set(reconnectingIds),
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

export async function probeDesktopRuntimeCapability(): Promise<DaemonRuntimeCapability | null> {
  if (!isDesktopLocalDaemonSupported()) return null
  try {
    return await tauriInvoke<DaemonRuntimeCapability>("daemon_runtime_capability")
  } catch {
    return null
  }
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

export async function startLocalDaemon(machineId: string): Promise<LocalDaemonStartResult> {
  if (!isDesktopLocalDaemonSupported()) {
    return { success: false, alreadyRunning: false, message: "Local daemon restart is unavailable on this client." }
  }
  try {
    const result = await tauriInvoke<{ success?: unknown; alreadyRunning?: unknown; message?: unknown }>(
      "daemon_start_local",
      { machineId },
    )
    return {
      success: result?.success === true,
      alreadyRunning: result?.alreadyRunning === true,
      message: typeof result?.message === "string" ? result.message : "",
    }
  } catch (error) {
    if (isOutdatedNativeError(error)) outdatedBinary = true
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "Failed to start local daemon"
    return { success: false, alreadyRunning: false, message }
  }
}

export const isLocalMachineReconnecting = (machineId: string): boolean => reconnectingIds.has(machineId)
export const isLocalAutoRestartSuppressed = (machineId: string): boolean => suppressedIds.has(machineId)
export const clearSuppressedLocalAutoRestart = (machineId: string): void => { suppressedIds.delete(machineId) }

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
  suppressedIds.delete(machineId)
  if (reconnectingIds.delete(machineId)) emitState()
}

export function suppressLocalAutoRestart(machineId: string): void {
  clearSettleTimer(machineId)
  suppressedIds.add(machineId)
  if (reconnectingIds.delete(machineId)) emitState()
}

export function resetDesktopLocalDaemonForTest(): void {
  for (const timer of settleTimers.values()) clearTimeout(timer)
  settleTimers.clear()
  outdatedBinary = false
  localMachinesCache = EMPTY_MACHINES
  reconnectingIds = new Set<string>()
  suppressedIds = new Set<string>()
  emitState()
}
