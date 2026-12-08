import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import { LOCAL_MACHINE_ID_HEADER } from "@alook/shared/community-cli-contract"
import { isOutdatedNativeError } from "../native-error"

const HEALTHY_TTL_MS = 15_000
const UNAVAILABLE_TTL_MS = 5_000

export type LocalBridgeStatus = {
  available: boolean
  machineId: string | null
}

type CachedStatus = LocalBridgeStatus & {
  checkedAt: number
}

let cached: CachedStatus | null = null
let inFlight: Promise<LocalBridgeStatus> | null = null
let outdatedBinary = false
let listenersInstalled = false
let handleWindowWake: (() => void) | null = null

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
    return { available: false, machineId: null }
  }
  installRefreshListeners()
  if (inFlight) return inFlight

  let probe: Promise<LocalBridgeStatus> | null = null
  probe = (async (): Promise<LocalBridgeStatus> => {
    try {
      const result = await tauriInvoke<{ available?: unknown; machineId?: unknown }>(
        "daemon_local_bridge_status",
      )
      const machineId = typeof result?.machineId === "string" && result.machineId.trim().length > 0
        ? result.machineId.trim()
        : null
      const available = result?.available === true && machineId !== null
      const next: CachedStatus = { available, machineId: available ? machineId : null, checkedAt: Date.now() }
      cached = next
      return { available: next.available, machineId: next.machineId }
    } catch (error) {
      if (isOutdatedNativeError(error)) {
        outdatedBinary = true
      }
      const next: CachedStatus = { available: false, machineId: null, checkedAt: Date.now() }
      cached = next
      return { available: false, machineId: null }
    } finally {
      if (inFlight === probe) inFlight = null
    }
  })()

  inFlight = probe
  return probe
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
      cached = { available: false, machineId: null, checkedAt: 0 }
    }
  } catch (error) {
    if (isOutdatedNativeError(error)) {
      outdatedBinary = true
    } else {
      cached = { available: false, machineId: null, checkedAt: 0 }
    }
  }
}

export function resetDesktopLocalBridgeForTest(): void {
  if (listenersInstalled && handleWindowWake && typeof window !== "undefined") {
    window.removeEventListener("focus", handleWindowWake)
    window.removeEventListener("online", handleWindowWake)
  }
  cached = null
  inFlight = null
  outdatedBinary = false
  listenersInstalled = false
  handleWindowWake = null
}
