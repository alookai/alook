import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import { LOCAL_MACHINE_ID_HEADER } from "@alook/shared/community-cli-contract"
import { isOutdatedNativeError } from "../native-error"

const HEALTHY_TTL_MS = 15_000
const UNAVAILABLE_TTL_MS = 5_000

export type LocalBridgeStatus = {
  available: boolean
  machineId: string | null
  protocolVersion?: number
  ownerUserId?: string | null
}

type CachedStatus = LocalBridgeStatus & {
  checkedAt: number
}

const UNAVAILABLE_STATUS: LocalBridgeStatus = Object.freeze({
  available: false,
  machineId: null,
})

let cached: CachedStatus | null = null
let statusSnapshot: LocalBridgeStatus = UNAVAILABLE_STATUS
let inFlight: Promise<LocalBridgeStatus> | null = null
let outdatedBinary = false
let listenersInstalled = false
let handleWindowWake: (() => void) | null = null
const statusListeners = new Set<() => void>()

function toPublicStatus(entry: LocalBridgeStatus): LocalBridgeStatus {
  if (!entry.available || !entry.machineId) return UNAVAILABLE_STATUS
  return {
    available: true,
    machineId: entry.machineId,
    ...(entry.protocolVersion !== undefined ? { protocolVersion: entry.protocolVersion } : {}),
    ...(entry.ownerUserId !== undefined ? { ownerUserId: entry.ownerUserId } : {}),
  }
}

function statusesEqual(a: LocalBridgeStatus, b: LocalBridgeStatus): boolean {
  return (
    a.available === b.available
    && a.machineId === b.machineId
    && a.protocolVersion === b.protocolVersion
    && a.ownerUserId === b.ownerUserId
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
      const available = result?.available === true && machineId !== null
      return commitCachedStatus({
        available,
        machineId: available ? machineId : null,
        ...(available && protocolVersion !== undefined ? { protocolVersion } : {}),
        ...(available && ownerUserId !== undefined ? { ownerUserId } : {}),
        checkedAt: Date.now(),
      })
    } catch (error) {
      if (isOutdatedNativeError(error)) {
        outdatedBinary = true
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

export function markLocalBridgeUnavailable(): void {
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

export function resetDesktopLocalBridgeForTest(): void {
  if (listenersInstalled && handleWindowWake && typeof window !== "undefined") {
    window.removeEventListener("focus", handleWindowWake)
    window.removeEventListener("online", handleWindowWake)
  }
  cached = null
  statusSnapshot = UNAVAILABLE_STATUS
  inFlight = null
  outdatedBinary = false
  listenersInstalled = false
  handleWindowWake = null
  statusListeners.clear()
}
