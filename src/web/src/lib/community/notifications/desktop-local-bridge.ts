import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import { LOCAL_MACHINE_ID_HEADER } from "@alook/shared/community-cli-contract"
import { clearDesktopOwnerAuthCaches } from "@/lib/owner-auth/egress-stub"
import { isOutdatedNativeError } from "../native-error"

const HEALTHY_TTL_MS = 15_000
const UNAVAILABLE_TTL_MS = 5_000

const LOCAL_BRIDGE_UNAVAILABLE_REASONS = [
  "no_active_account",
  "no_data_dir",
  "pipe_not_found",
  "socket_not_found",
  "account_changed",
  "ipc_error",
] as const

export type LocalBridgeUnavailableReason = (typeof LOCAL_BRIDGE_UNAVAILABLE_REASONS)[number]

const LOCAL_BRIDGE_UNAVAILABLE_REASON_SET = new Set<string>(LOCAL_BRIDGE_UNAVAILABLE_REASONS)

function parseUnavailableReason(raw: unknown): LocalBridgeUnavailableReason | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  return LOCAL_BRIDGE_UNAVAILABLE_REASON_SET.has(trimmed)
    ? (trimmed as LocalBridgeUnavailableReason)
    : undefined
}

export type LocalBridgeStatus = {
  available: boolean
  machineId: string | null
  protocolVersion?: number
  ownerUserId?: string | null
  installSource?: string | null
  unavailableReason?: LocalBridgeUnavailableReason
}

export type LocalBridgeRefreshError = "ipc_error"

export type LocalBridgeReprobeResult = {
  ok: boolean
  healthyCount: number
  changed: boolean
  unsupported: boolean
}

const UNAVAILABLE_REPROBE: LocalBridgeReprobeResult = Object.freeze({
  ok: false,
  healthyCount: 0,
  changed: false,
  unsupported: false,
})

const UNSUPPORTED_REPROBE: LocalBridgeReprobeResult = Object.freeze({
  ok: false,
  healthyCount: 0,
  changed: false,
  unsupported: true,
})

type CachedStatus = LocalBridgeStatus & {
  checkedAt: number
}

const UNAVAILABLE_STATUS: LocalBridgeStatus = Object.freeze({
  available: false,
  machineId: null,
})

export type SyncedDesktopAccountSnapshot = {
  userId: string | null
  authGeneration: number
}

let cached: CachedStatus | null = null
let statusSnapshot: LocalBridgeStatus = UNAVAILABLE_STATUS
let inFlight: Promise<LocalBridgeStatus> | null = null
let outdatedBinary = false
let lastRefreshError: LocalBridgeRefreshError | null = null
let reprobeUnsupported = false
let accountSyncOutdated = false
let lastSyncedAccount: SyncedDesktopAccountSnapshot | null = null
let accountSyncQueue: Promise<void> = Promise.resolve()
let listenersInstalled = false
let handleWindowWake: (() => void) | null = null
const statusListeners = new Set<() => void>()

function toPublicStatus(entry: LocalBridgeStatus): LocalBridgeStatus {
  if (!entry.available || !entry.machineId) {
    return entry.unavailableReason
      ? { available: false, machineId: null, unavailableReason: entry.unavailableReason }
      : UNAVAILABLE_STATUS
  }
  return {
    available: true,
    machineId: entry.machineId,
    ...(entry.protocolVersion !== undefined ? { protocolVersion: entry.protocolVersion } : {}),
    ...(entry.ownerUserId !== undefined ? { ownerUserId: entry.ownerUserId } : {}),
    ...(entry.installSource !== undefined ? { installSource: entry.installSource } : {}),
  }
}

function statusesEqual(a: LocalBridgeStatus, b: LocalBridgeStatus): boolean {
  return (
    a.available === b.available
    && a.machineId === b.machineId
    && a.protocolVersion === b.protocolVersion
    && a.ownerUserId === b.ownerUserId
    && a.installSource === b.installSource
    && a.unavailableReason === b.unavailableReason
  )
}

function commitCachedStatus(next: CachedStatus): LocalBridgeStatus {
  cached = next
  const nextPublic = toPublicStatus(next)
  if (!statusesEqual(statusSnapshot, nextPublic)) {
    statusSnapshot = nextPublic
    for (const listener of statusListeners) {
      listener()
    }
  }
  return statusSnapshot
}

function isDesktopBridgeRuntime(): boolean {
  return isTauri() && isDesktop()
}

function installRefreshListeners(): void {
  if (listenersInstalled || typeof window === "undefined") return
  listenersInstalled = true
  handleWindowWake = () => {
    if (outdatedBinary || !isDesktopBridgeRuntime()) return
    cached = cached ? { ...cached, checkedAt: 0 } : null
    void refreshLocalBridgeStatus()
  }
  window.addEventListener("focus", handleWindowWake)
  window.addEventListener("online", handleWindowWake)
}

function isCacheFresh(entry: CachedStatus, now: number): boolean {
  const ttl = entry.available ? HEALTHY_TTL_MS : UNAVAILABLE_TTL_MS
  return now - entry.checkedAt < ttl
}

export async function refreshLocalBridgeStatus(): Promise<LocalBridgeStatus> {
  if (!isDesktopBridgeRuntime() || outdatedBinary) {
    return UNAVAILABLE_STATUS
  }
  installRefreshListeners()
  if (inFlight) return inFlight

  let probe: Promise<LocalBridgeStatus> | null = null
  probe = (async (): Promise<LocalBridgeStatus> => {
    try {
      const result = await tauriInvoke<{
        available?: unknown
        protocolVersion?: unknown
        machineId?: unknown
        ownerUserId?: unknown
        installSource?: unknown
        unavailableReason?: unknown
      }>("daemon_local_bridge_status")
      const machineId = typeof result?.machineId === "string" && result.machineId.trim().length > 0
        ? result.machineId.trim()
        : null
      const protocolVersion = typeof result?.protocolVersion === "number" && Number.isFinite(result.protocolVersion)
        ? result.protocolVersion
        : undefined
      const ownerUserId = typeof result?.ownerUserId === "string" && result.ownerUserId.trim().length > 0
        ? result.ownerUserId.trim()
        : result?.ownerUserId === null
          ? null
          : undefined
      const installSource = typeof result?.installSource === "string" && result.installSource.trim().length > 0
        ? result.installSource.trim()
        : undefined
      const available = result?.available === true && machineId !== null
      const unavailableReason = !available ? parseUnavailableReason(result?.unavailableReason) : undefined
      lastRefreshError = null
      return commitCachedStatus({
        available,
        machineId: available ? machineId : null,
        ...(available && protocolVersion !== undefined ? { protocolVersion } : {}),
        ...(available && ownerUserId !== undefined ? { ownerUserId } : {}),
        ...(available && installSource !== undefined ? { installSource } : {}),
        ...(unavailableReason ? { unavailableReason } : {}),
        checkedAt: Date.now(),
      })
    } catch (error) {
      if (isOutdatedNativeError(error)) {
        outdatedBinary = true
        lastRefreshError = null
      } else {
        lastRefreshError = "ipc_error"
      }
      return commitCachedStatus({ available: false, machineId: null, checkedAt: Date.now() })
    } finally {
      if (inFlight === probe) inFlight = null
    }
  })()

  inFlight = probe
  return probe
}

export function getCachedLocalBridgeStatus(): LocalBridgeStatus {
  if (!isDesktopBridgeRuntime() || outdatedBinary) return UNAVAILABLE_STATUS
  return statusSnapshot
}

export async function ensureLocalBridgeStatus(): Promise<LocalBridgeStatus> {
  if (!isDesktopBridgeRuntime() || outdatedBinary) return UNAVAILABLE_STATUS
  installRefreshListeners()
  const now = Date.now()
  if (cached && isCacheFresh(cached, now)) {
    return statusSnapshot
  }
  return refreshLocalBridgeStatus()
}

export function getLastLocalBridgeRefreshError(): LocalBridgeRefreshError | null {
  if (!isDesktopBridgeRuntime() || outdatedBinary) return null
  return lastRefreshError
}

export function isLocalBridgeOutdated(): boolean {
  return outdatedBinary
}

export function markLocalBridgeUnavailable(): void {
  lastRefreshError = null
  commitCachedStatus({ available: false, machineId: null, checkedAt: 0 })
}

export function subscribeLocalBridgeStatus(listener: () => void): () => void {
  statusListeners.add(listener)
  return () => {
    statusListeners.delete(listener)
  }
}

export function getLocalBridgeHeader(): Record<string, string> {
  if (!isDesktopBridgeRuntime() || outdatedBinary) return {}
  installRefreshListeners()
  const now = Date.now()
  if (!cached || !isCacheFresh(cached, now)) {
    void refreshLocalBridgeStatus()
  }
  if (cached?.available && cached.machineId) {
    return { [LOCAL_MACHINE_ID_HEADER]: cached.machineId }
  }
  return {}
}

export async function pushLocalWakesBestEffort(
  machineId: string,
  localWakes: readonly unknown[],
): Promise<void> {
  if (!isDesktopBridgeRuntime() || outdatedBinary || !machineId || localWakes.length === 0) return
  try {
    const result = await tauriInvoke<{ delivered?: unknown }>("daemon_local_bridge_push_wakes", {
      machineId,
      frames: [...localWakes],
    })
    if (result && result.delivered === false) {
      markLocalBridgeUnavailable()
    }
  } catch (error) {
    if (isOutdatedNativeError(error)) {
      outdatedBinary = true
      markLocalBridgeUnavailable()
    } else {
      markLocalBridgeUnavailable()
    }
  }
}

export function isLocalBridgeReprobeUnsupported(): boolean {
  return reprobeUnsupported || outdatedBinary
}

export async function reprobeLocalBridgeRuntimes(
  machineId: string,
): Promise<LocalBridgeReprobeResult> {
  const trimmedId = typeof machineId === "string" ? machineId.trim() : ""
  if (!isDesktopBridgeRuntime() || !trimmedId) {
    return UNAVAILABLE_REPROBE
  }
  if (reprobeUnsupported || outdatedBinary) {
    return UNSUPPORTED_REPROBE
  }
  try {
    const result = await tauriInvoke<{
      ok?: unknown
      healthyCount?: unknown
      changed?: unknown
      unsupported?: unknown
    }>("daemon_local_bridge_reprobe_runtimes", { machineId: trimmedId })
    if (result?.unsupported === true) {
      reprobeUnsupported = true
      return UNSUPPORTED_REPROBE
    }
    if (result?.ok === true) {
      const healthyCount =
        typeof result.healthyCount === "number"
        && Number.isFinite(result.healthyCount)
        && result.healthyCount >= 0
          ? Math.floor(result.healthyCount)
          : 0
      return {
        ok: true,
        healthyCount,
        changed: result.changed === true,
        unsupported: false,
      }
    }
    return UNAVAILABLE_REPROBE
  } catch (error) {
    if (isOutdatedNativeError(error)) {
      reprobeUnsupported = true
      return UNSUPPORTED_REPROBE
    }
    return UNAVAILABLE_REPROBE
  }
}

export function getSyncedDesktopAccountSnapshot(): SyncedDesktopAccountSnapshot | null {
  if (!isDesktopBridgeRuntime() || accountSyncOutdated) return null
  return lastSyncedAccount
}

export function isDesktopAccountSyncOutdated(): boolean {
  return accountSyncOutdated
}

export function syncDesktopActiveAccount(userId: string | null): Promise<void> {
  if (!isDesktopBridgeRuntime()) return Promise.resolve()
  const normalized = typeof userId === "string" && userId.trim().length > 0 ? userId.trim() : null
  const run = accountSyncQueue.then(async () => {
    if (!isDesktopBridgeRuntime() || accountSyncOutdated) return
    if (lastSyncedAccount !== null && lastSyncedAccount.userId === normalized) return
    lastSyncedAccount = null
    clearDesktopOwnerAuthCaches()
    markLocalBridgeUnavailable()
    try {
      const rawGen = await tauriInvoke<number>("desktop_set_active_account", { userId: normalized })
      const authGeneration =
        typeof rawGen === "number" && Number.isFinite(rawGen) && rawGen >= 0 ? Math.floor(rawGen) : 0
      lastSyncedAccount = { userId: normalized, authGeneration }
    } catch (error) {
      if (isOutdatedNativeError(error)) {
        accountSyncOutdated = true
        return
      }
      lastSyncedAccount = null
      throw error
    }
  })
  accountSyncQueue = run.catch(() => {})
  return run
}

export function resetDesktopLocalBridgeForTest(): void {
  if (listenersInstalled && handleWindowWake && typeof window !== "undefined") {
    window.removeEventListener("focus", handleWindowWake)
    window.removeEventListener("online", handleWindowWake)
  }
  cached = null
  statusSnapshot = UNAVAILABLE_STATUS
  inFlight = null
  outdatedBinary = false
  lastRefreshError = null
  reprobeUnsupported = false
  accountSyncOutdated = false
  lastSyncedAccount = null
  accountSyncQueue = Promise.resolve()
  listenersInstalled = false
  handleWindowWake = null
  statusListeners.clear()
}
