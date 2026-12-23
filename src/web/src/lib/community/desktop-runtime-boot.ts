import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import {
  recordClientErrorBreadcrumb,
  reportClientError,
  type ReportClientErrorOptions,
} from "@alook/shared/client-errors/collector"
import { isOutdatedNativeError } from "./native-error"

type NativeRuntimeBootPhase =
  | "checking"
  | "downloading"
  | "verifying"
  | "ready"
  | "error"

export type DesktopRuntimeBootPhase = NativeRuntimeBootPhase | "starting"

type DesktopRuntimeBootAsset = "runtime" | "connector"

export interface DesktopRuntimeBootSnapshot {
  phase: NativeRuntimeBootPhase
  downloadedBytes: number
  totalBytes: number | null
  currentAsset: DesktopRuntimeBootAsset | null
  errorMessage: string | null
  retryable: boolean
}

export const DESKTOP_RUNTIME_BOOT_CHECK_REVEAL_MS = 220

const READY_SNAPSHOT: DesktopRuntimeBootSnapshot = {
  phase: "ready",
  downloadedBytes: 0,
  totalBytes: null,
  currentAsset: null,
  errorMessage: null,
  retryable: false,
}

const INITIAL_CHECKING_SNAPSHOT: DesktopRuntimeBootSnapshot = {
  phase: "checking",
  downloadedBytes: 0,
  totalBytes: null,
  currentAsset: null,
  errorMessage: null,
  retryable: false,
}

type TauriChannel<T = unknown> = {
  onmessage: (payload: T) => void
}

type TauriCoreWindow = Window & {
  __TAURI__?: {
    core?: {
      Channel?: new <T = unknown>() => TauriChannel<T>
    }
  }
}

const BOOT_STATUS_POLL_INTERVAL_MS = 250
const BOOT_STATUS_POLL_MAX_MS = 120_000
const BOOT_NON_TERMINAL_WATCHDOG_MS = 120_000

let currentSnapshot: DesktopRuntimeBootSnapshot = INITIAL_CHECKING_SNAPSHOT
let snapshotVersion = 0
let bootOutdated = false
let refCount = 0
let activeRegistrationId: number | null = null
let activeChannel: TauriChannel<unknown> | null = null
let pollTimer: ReturnType<typeof setTimeout> | null = null
let watchdogTimer: ReturnType<typeof setTimeout> | null = null
let connectGeneration = 0
const listeners = new Set<() => void>()

function isTerminalBootPhase(phase: DesktopRuntimeBootPhase): boolean {
  return phase === "ready" || phase === "error"
}

function bootPhaseRank(phase: DesktopRuntimeBootPhase): number {
  switch (phase) {
    case "checking":
      return 0
    case "downloading":
      return 1
    case "verifying":
      return 2
    case "starting":
      return 3
    case "ready":
      return 4
    case "error":
      return 4
  }
}

function isDesktopBootRuntime(): boolean {
  return isTauri() && isDesktop()
}

function isNativeBootPhase(value: unknown): value is NativeRuntimeBootPhase {
  return (
    value === "checking"
    || value === "downloading"
    || value === "verifying"
    || value === "ready"
    || value === "error"
  )
}

function isBootAsset(value: unknown): value is DesktopRuntimeBootAsset {
  return value === "runtime" || value === "connector"
}

export function normalizeBootSnapshot(raw: unknown): DesktopRuntimeBootSnapshot {
  if (!raw || typeof raw !== "object") return READY_SNAPSHOT
  const record = raw as Record<string, unknown>
  // Native runtime boot stream strictly owns runtime preparation; any stray "starting"
  // or unknown phase collapses safely to "ready" so Web's single localStage owns launch.
  const phase: NativeRuntimeBootPhase = isNativeBootPhase(record.phase) ? record.phase : "ready"
  const downloadedBytes =
    typeof record.downloadedBytes === "number" && Number.isFinite(record.downloadedBytes) && record.downloadedBytes >= 0
      ? Math.floor(record.downloadedBytes)
      : 0
  const rawTotal = record.totalBytes
  const totalBytes =
    typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal > 0
      ? Math.floor(rawTotal)
      : null
  const clampedDownloaded = totalBytes !== null ? Math.min(downloadedBytes, totalBytes) : downloadedBytes
  const currentAsset = isBootAsset(record.currentAsset) ? record.currentAsset : null
  const errorMessage =
    typeof record.errorMessage === "string" && record.errorMessage.trim().length > 0
      ? record.errorMessage.trim()
      : null
  const retryable = record.retryable === true || phase === "error"
  return {
    phase,
    downloadedBytes: clampedDownloaded,
    totalBytes,
    currentAsset,
    errorMessage,
    retryable,
  }
}

function snapshotsEqual(a: DesktopRuntimeBootSnapshot, b: DesktopRuntimeBootSnapshot): boolean {
  return (
    a.phase === b.phase
    && a.downloadedBytes === b.downloadedBytes
    && a.totalBytes === b.totalBytes
    && a.currentAsset === b.currentAsset
    && a.errorMessage === b.errorMessage
    && a.retryable === b.retryable
  )
}

function commitSnapshot(next: DesktopRuntimeBootSnapshot, options?: { allowReset?: boolean }): void {
  let effective = next
  if (!options?.allowReset && effective.phase !== "error" && currentSnapshot.phase !== "error") {
    // Keep phase and downloadedBytes monotonically non-decreasing within a single boot attempt
    // so mirror fallback retries or stale snapshots never jump the progress bar backward.
    if (bootPhaseRank(effective.phase) < bootPhaseRank(currentSnapshot.phase)) {
      return
    }
    if (currentSnapshot.phase === "downloading" && effective.phase === "downloading") {
      const clampedBytes = Math.max(currentSnapshot.downloadedBytes, effective.downloadedBytes)
      const bounded =
        effective.totalBytes !== null ? Math.min(clampedBytes, effective.totalBytes) : clampedBytes
      if (bounded !== effective.downloadedBytes) {
        effective = { ...effective, downloadedBytes: bounded }
      }
    }
  }
  snapshotVersion += 1
  if (snapshotsEqual(currentSnapshot, effective)) {
    if (!isTerminalBootPhase(currentSnapshot.phase) && refCount > 0 && !bootOutdated) {
      armNonTerminalWatchdog(connectGeneration)
    }
    return
  }
  const phaseChanged = currentSnapshot.phase !== effective.phase
  currentSnapshot = effective
  if (isTerminalBootPhase(currentSnapshot.phase)) {
    clearWatchdogTimer()
  } else if (refCount > 0 && !bootOutdated) {
    armNonTerminalWatchdog(connectGeneration)
  }
  if (phaseChanged) {
    recordClientErrorBreadcrumb(`boot:${effective.phase}`)
  }
  for (const listener of listeners) {
    listener()
  }
}

function clearStatusPollTimer(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
}

function clearWatchdogTimer(): void {
  if (watchdogTimer !== null) {
    clearTimeout(watchdogTimer)
    watchdogTimer = null
  }
}

function armNonTerminalWatchdog(generation: number): void {
  clearWatchdogTimer()
  if (refCount <= 0 || bootOutdated || isTerminalBootPhase(currentSnapshot.phase)) return
  watchdogTimer = setTimeout(() => {
    watchdogTimer = null
    if (
      generation !== connectGeneration
      || refCount <= 0
      || bootOutdated
      || isTerminalBootPhase(currentSnapshot.phase)
    ) {
      return
    }
    clearStatusPollTimer()
    commitSnapshot({
      phase: "error",
      downloadedBytes: currentSnapshot.downloadedBytes,
      totalBytes: currentSnapshot.totalBytes,
      currentAsset: currentSnapshot.currentAsset,
      errorMessage: "Check your connection and try again.",
      retryable: true,
    })
  }, BOOT_NON_TERMINAL_WATCHDOG_MS)
}

function detachActiveChannel(): void {
  clearStatusPollTimer()
  clearWatchdogTimer()
  const regId = activeRegistrationId
  const ch = activeChannel
  activeRegistrationId = null
  activeChannel = null
  if (ch) {
    ch.onmessage = () => {}
  }
  if (regId !== null && isDesktopBootRuntime() && !bootOutdated) {
    void tauriInvoke<void>("desktop_runtime_boot_unlisten", { registrationId: regId }).catch(() => {})
  }
}

function startBoundedStatusPolling(generation: number): void {
  clearStatusPollTimer()
  const startedAt = Date.now()

  const pollOnce = () => {
    if (generation !== connectGeneration || refCount <= 0 || bootOutdated) return
    const beforeVersion = snapshotVersion
    void tauriInvoke<unknown>("desktop_runtime_boot_status")
      .then((snap) => {
        if (generation !== connectGeneration || refCount <= 0) return
        const normalized = normalizeBootSnapshot(snap)
        if (snapshotVersion === beforeVersion || !isTerminalBootPhase(currentSnapshot.phase)) {
          commitSnapshot(normalized)
        }
        if (isTerminalBootPhase(currentSnapshot.phase)) {
          clearStatusPollTimer()
          return
        }
        if (Date.now() - startedAt >= BOOT_STATUS_POLL_MAX_MS) {
          clearStatusPollTimer()
          commitSnapshot({
            phase: "error",
            downloadedBytes: currentSnapshot.downloadedBytes,
            totalBytes: currentSnapshot.totalBytes,
            currentAsset: currentSnapshot.currentAsset,
            errorMessage: "Check your connection and try again.",
            retryable: true,
          })
          return
        }
        pollTimer = setTimeout(pollOnce, BOOT_STATUS_POLL_INTERVAL_MS)
      })
      .catch((statusErr: unknown) => {
        if (generation !== connectGeneration) return
        clearStatusPollTimer()
        if (isOutdatedNativeError(statusErr)) {
          bootOutdated = true
          commitSnapshot(READY_SNAPSHOT)
          return
        }
        commitSnapshot({
          phase: "error",
          downloadedBytes: currentSnapshot.downloadedBytes,
          totalBytes: currentSnapshot.totalBytes,
          currentAsset: currentSnapshot.currentAsset,
          errorMessage: "Check your connection and try again.",
          retryable: true,
        })
      })
  }

  pollOnce()
}

function startChannelConnection(): void {
  if (!isDesktopBootRuntime() || bootOutdated) {
    commitSnapshot(READY_SNAPSHOT)
    return
  }
  if (activeChannel !== null) return

  const generation = ++connectGeneration
  armNonTerminalWatchdog(generation)
  const ChannelCtor =
    typeof window !== "undefined"
      ? (window as TauriCoreWindow).__TAURI__?.core?.Channel
      : undefined

  if (typeof ChannelCtor === "function") {
    const channel = new ChannelCtor<unknown>()
    activeChannel = channel
    const listenStartVersion = snapshotVersion
    channel.onmessage = (payload: unknown) => {
      if (generation !== connectGeneration) return
      commitSnapshot(normalizeBootSnapshot(payload))
    }
    void tauriInvoke<{ registrationId?: unknown; snapshot?: unknown }>(
      "desktop_runtime_boot_listen",
      { channel },
    )
      .then((res) => {
        if (generation !== connectGeneration || refCount <= 0) {
          if (typeof res?.registrationId === "number") {
            void tauriInvoke<void>("desktop_runtime_boot_unlisten", {
              registrationId: res.registrationId,
            }).catch(() => {})
          }
          return
        }
        activeRegistrationId =
          typeof res?.registrationId === "number" ? res.registrationId : null
        // Guard against a stale registration snapshot overwriting a newer channel update or terminal state.
        if (snapshotVersion === listenStartVersion && !isTerminalBootPhase(currentSnapshot.phase)) {
          commitSnapshot(normalizeBootSnapshot(res?.snapshot))
        }
      })
      .catch((error: unknown) => {
        if (generation !== connectGeneration) return
        activeChannel = null
        if (isOutdatedNativeError(error)) {
          bootOutdated = true
          commitSnapshot(READY_SNAPSHOT)
          return
        }
        startBoundedStatusPolling(generation)
      })
    return
  }

  startBoundedStatusPolling(generation)
}

export function subscribeDesktopRuntimeBoot(listener: () => void): () => void {
  listeners.add(listener)
  refCount += 1
  if (refCount === 1) {
    startChannelConnection()
  }
  return () => {
    listeners.delete(listener)
    refCount = Math.max(0, refCount - 1)
    if (refCount === 0) {
      connectGeneration += 1
      detachActiveChannel()
    }
  }
}

export function getDesktopRuntimeBootSnapshot(): DesktopRuntimeBootSnapshot {
  if (!isDesktopBootRuntime() || bootOutdated) return READY_SNAPSHOT
  return currentSnapshot
}

export async function retryDesktopRuntimeBootNative(
  bypassCachedSlot = true,
): Promise<DesktopRuntimeBootSnapshot> {
  if (!isDesktopBootRuntime() || bootOutdated) {
    commitSnapshot(READY_SNAPSHOT)
    return READY_SNAPSHOT
  }
  clearStatusPollTimer()
  commitSnapshot(INITIAL_CHECKING_SNAPSHOT, { allowReset: true })
  armNonTerminalWatchdog(connectGeneration)
  const retryVersion = snapshotVersion
  try {
    const res = await tauriInvoke<unknown>("desktop_runtime_boot_retry", { bypassCachedSlot })
    const normalized = normalizeBootSnapshot(res)
    if (snapshotVersion === retryVersion) {
      commitSnapshot(normalized)
    }
    if (activeChannel === null && refCount > 0 && !isTerminalBootPhase(currentSnapshot.phase)) {
      startBoundedStatusPolling(connectGeneration)
    }
    return currentSnapshot
  } catch (error: unknown) {
    if (isOutdatedNativeError(error)) {
      bootOutdated = true
      commitSnapshot(READY_SNAPSHOT)
      return READY_SNAPSHOT
    }
    const failed: DesktopRuntimeBootSnapshot = {
      phase: "error",
      downloadedBytes: currentSnapshot.downloadedBytes,
      totalBytes: currentSnapshot.totalBytes,
      currentAsset: currentSnapshot.currentAsset,
      errorMessage: "Check your connection and try again.",
      retryable: true,
    }
    if (snapshotVersion === retryVersion) {
      commitSnapshot(failed)
    }
    return currentSnapshot
  }
}

/**
 * Emit a strictly 0-PII Desktop runtime boot telemetry event, explicitly excluding global
 * breadcrumbs so unrelated route/session breadcrumbs can never leak into boot reports.
 */
export function reportDesktopBootClientError(
  message: string,
  options: Omit<ReportClientErrorOptions, "boundary" | "noStack" | "breadcrumbs">,
): boolean {
  return reportClientError(message, {
    ...options,
    boundary: "desktop_runtime_boot",
    noStack: true,
    breadcrumbs: [],
  })
}

/**
 * Strictly monotonic progress scale across Logo boot phases:
 * checking (0%) -> downloading (4%..84%) -> verifying (90%) -> starting (96%) -> ready (100%).
 */
export function resolveBootProgressScale(
  phase: DesktopRuntimeBootPhase,
  downloadedBytes: number,
  totalBytes: number | null,
): number {
  switch (phase) {
    case "downloading":
      if (totalBytes !== null && Number.isFinite(totalBytes) && totalBytes > 0) {
        const ratio = Math.min(1, Math.max(0, downloadedBytes / totalBytes))
        return Math.min(0.84, Math.max(0.04, ratio * 0.84))
      }
      return 0.25
    case "verifying":
      return 0.9
    case "starting":
      return 0.96
    case "ready":
      return 1
    case "checking":
    case "error":
      return 0
  }
}

function formatByteSize(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0)
  const megabytes = safe / (1024 * 1024)
  if (megabytes >= 1) {
    return `${megabytes.toFixed(1)} MB`
  }
  const kilobytes = Math.max(0, Math.round(safe / 1024))
  return `${kilobytes} KB`
}

export function formatBootByteProgress(downloadedBytes: number, totalBytes: number | null): string {
  const safeDownloaded = Math.max(0, Number.isFinite(downloadedBytes) ? downloadedBytes : 0)
  if (totalBytes !== null && Number.isFinite(totalBytes) && totalBytes > 0) {
    const clamped = Math.min(safeDownloaded, totalBytes)
    return `${formatByteSize(clamped)} / ${formatByteSize(totalBytes)}`
  }
  if (safeDownloaded === 0) return ""
  return formatByteSize(safeDownloaded)
}

export function resolveBootCopy(params: {
  phase: DesktopRuntimeBootPhase
  offline?: boolean
  errorMessage?: string | null
  checkingRevealed?: boolean
}): { title: string | null; detail: string | null } {
  switch (params.phase) {
    case "checking":
      return {
        title: params.checkingRevealed ? "Preparing Alook…" : null,
        detail: null,
      }
    case "downloading":
      return {
        title: "Downloading components…",
        detail: null,
      }
    case "verifying":
      return {
        title: "Verifying installation…",
        detail: null,
      }
    case "starting":
      return {
        title: "Starting up…",
        detail: null,
      }
    case "error":
      return {
        title: "Couldn’t finish setup.",
        detail: params.offline
          ? "You’re offline. Reconnect and try again."
          : (params.errorMessage?.trim() || "Check your connection and try again."),
      }
    case "ready":
      return { title: null, detail: null }
  }
}

export function resetDesktopRuntimeBootForTest(): void {
  connectGeneration += 1
  detachActiveChannel()
  refCount = 0
  bootOutdated = false
  snapshotVersion = 0
  currentSnapshot = INITIAL_CHECKING_SNAPSHOT
  listeners.clear()
}
