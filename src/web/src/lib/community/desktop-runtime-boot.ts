import * as m from "#paraglide/messages"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import type { BootIpcFailureReason } from "@alook/shared/client-errors"
import {
  recordClientErrorBreadcrumb,
  reportClientError,
  type ReportClientErrorOptions,
} from "@alook/shared/client-errors/collector"
import {
  evaluateBudget,
  getBusinessDocumentReloadEpoch,
  reloadForLatestDocument,
} from "../business-schema-lifecycle"
import {
  businessUpdateMarker,
  fetchLiveVersion,
  type LiveWebVersion,
} from "../service-worker/business-upgrade"
import { WEB_BUILD_ID } from "../web-build"
import { isOutdatedNativeError } from "./native-error"

type NativeRuntimeBootPhase =
  | "checking"
  | "downloading"
  | "verifying"
  | "ready"
  | "error"

export type DesktopRuntimeBootPhase = NativeRuntimeBootPhase | "starting"

export type DesktopRuntimeStartingStage = "start_local" | "auto_pair"

export const DESKTOP_RUNTIME_BOOT_STARTING_TICK_MS = 500

export interface DesktopRuntimeBootSnapshot {
  phase: NativeRuntimeBootPhase
  downloadedBytes: number
  totalBytes: number | null
  errorMessage: string | null
  retryable: boolean
}

export const DESKTOP_RUNTIME_BOOT_CHECK_REVEAL_MS = 220

const READY_SNAPSHOT: DesktopRuntimeBootSnapshot = {
  phase: "ready",
  downloadedBytes: 0,
  totalBytes: null,
  errorMessage: null,
  retryable: false,
}

const INITIAL_CHECKING_SNAPSHOT: DesktopRuntimeBootSnapshot = {
  phase: "checking",
  downloadedBytes: 0,
  totalBytes: null,
  errorMessage: null,
  retryable: false,
}

const CORRUPT_BOOT_SNAPSHOT_ERROR: DesktopRuntimeBootSnapshot = {
  phase: "error",
  downloadedBytes: 0,
  totalBytes: null,
  get errorMessage() { return m.errors_view_recovery_check_connection() },
  retryable: true,
}

type TauriChannel<T = unknown> = {
  onmessage: (payload: T) => void
}

type TauriCoreWindow = Window & {
  __ALOOK_NATIVE_RUNTIME__?: {
    appVersion?: unknown
  }
  __TAURI__?: {
    app?: {
      getVersion?: () => Promise<unknown>
    }
    core?: {
      Channel?: new <T = unknown>() => TauriChannel<T>
    }
  }
}

const SHELL_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const BOOT_RETRY_WEB_RELOAD_STORAGE_KEY = "alook:boot-retry-web-reload"
const BOOT_RETRY_WEB_RELOAD_MAX_TIMEOUT_MS = 2_000
const BOOT_STATUS_POLL_INTERVAL_MS = 250
const BOOT_STATUS_POLL_STALL_MS = 120_000
const BOOT_STATUS_POLL_MAX_MS = 1_260_000
const BOOT_NON_TERMINAL_WATCHDOG_MS = 120_000

let currentSnapshot: DesktopRuntimeBootSnapshot = INITIAL_CHECKING_SNAPSHOT
let snapshotVersion = 0
let bootOutdated = false
let refCount = 0
let activeRegistrationId: number | null = null
let activeChannel: TauriChannel<unknown> | null = null
let pollTimer: ReturnType<typeof setTimeout> | null = null
let watchdogTimer: ReturnType<typeof setTimeout> | null = null
let bootAttemptStartedAt = 0
let connectGeneration = 0
let retryInFlight: Promise<DesktopRuntimeBootSnapshot> | null = null
let retrySeq = 0
let cachedShellVersion: string | null = null
let shellVersionProbeStarted = false
let shellVersionResetEpoch = 0
type NativeBootSnapshotSource = "boot_listen" | "boot_channel" | "boot_status_poll" | "boot_retry"

export interface DesktopNativeBootBlockingState {
  probeReason:
    | "corrupt_boot_snapshot"
    | "offline"
    | "native_error"
    | BootIpcFailureReason
    | "ipc_watchdog_timeout"
    | "ipc_poll_timeout"
  stallStage: NativeBootSnapshotSource | "boot_watchdog" | "native_boot"
}

let lastBootIpcFailureReason: BootIpcFailureReason | null = null
let lastNativeBootBlockingState: DesktopNativeBootBlockingState | null = null
const bootRetryReloadTargets = new Set<string>()
const listeners = new Set<() => void>()

function normalizeShellVersion(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 32 || !SHELL_VERSION_RE.test(trimmed)) return null
  return trimmed
}

function readSyncInjectedShellVersion(): string | null {
  if (typeof window === "undefined") return null
  return normalizeShellVersion(
    (window as TauriCoreWindow).__ALOOK_NATIVE_RUNTIME__?.appVersion,
  )
}

export function getCachedDesktopShellVersion(): string | undefined {
  if (cachedShellVersion) return cachedShellVersion
  const injected = readSyncInjectedShellVersion()
  if (injected) {
    cachedShellVersion = injected
    return injected
  }
  return undefined
}

export function primeDesktopShellVersion(): void {
  if (getCachedDesktopShellVersion() || shellVersionProbeStarted || !isDesktopBootRuntime()) {
    return
  }
  shellVersionProbeStarted = true
  const getVersion =
    typeof window !== "undefined"
      ? (window as TauriCoreWindow).__TAURI__?.app?.getVersion
      : undefined
  if (typeof getVersion !== "function") return
  const epoch = shellVersionResetEpoch
  try {
    void Promise.resolve(getVersion())
      .then((ver) => {
        if (epoch !== shellVersionResetEpoch) return
        const normalized = normalizeShellVersion(ver)
        if (normalized) cachedShellVersion = normalized
      })
      .catch(() => {})
  } catch {}
}

export function classifyBootIpcError(error: unknown): BootIpcFailureReason {
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string"
          ? (error as { message: string }).message
          : ""
  const msg = raw.trim()
  if (!msg) return "ipc_unknown"
  if (/not\s+allowed\s+by\s+acl|not\s+allowed\s+on\s+any\s+window|\bacl\b|permission\s+denied/i.test(msg)) {
    return "ipc_acl_denied"
  }
  if (/command\s+\S+\s+not\s+found|unknown\s+command|not\s+found/i.test(msg)) {
    return "ipc_command_not_found"
  }
  if (/timed?\s*out|timeout|deadline/i.test(msg)) {
    return "ipc_timeout"
  }
  return "ipc_unknown"
}

export function getLastDesktopBootIpcFailureReason(): BootIpcFailureReason | null {
  return lastBootIpcFailureReason
}

export function getLastDesktopNativeBootBlockingState(): DesktopNativeBootBlockingState | null {
  return lastNativeBootBlockingState
}

function isBootBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

function recordBootIpcFailure(
  reason: BootIpcFailureReason,
  details?: {
    code?: string
    message?: string
    stallStage?: "boot_watchdog" | "boot_status_poll"
    elapsedMs?: number
  },
): void {
  lastBootIpcFailureReason = reason
  const elapsedMs =
    typeof details?.elapsedMs === "number" && Number.isFinite(details.elapsedMs)
      ? Math.min(86_400_000, Math.max(0, Math.round(details.elapsedMs)))
      : undefined
  reportDesktopBootClientError(details?.message ?? "Desktop runtime boot IPC failed", {
    kind: "native_boot_failed",
    code: details?.code ?? reason,
    force: true,
    state: {
      ipcFailureReason: reason,
      ...(details?.stallStage ? { stallStage: details.stallStage } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    },
  })
}

function makeCurrentRetryableErrorSnapshot(): DesktopRuntimeBootSnapshot {
  return {
    phase: "error",
    downloadedBytes: currentSnapshot.downloadedBytes,
    totalBytes: currentSnapshot.totalBytes,
    errorMessage: m.errors_view_recovery_check_connection(),
    retryable: true,
  }
}

function isTerminalBootPhase(phase: DesktopRuntimeBootPhase): boolean {
  return phase === "ready" || phase === "error"
}

const BOOT_PHASE_RANK: Record<DesktopRuntimeBootPhase, number> = {
  checking: 0,
  downloading: 1,
  verifying: 2,
  starting: 3,
  ready: 4,
  error: 4,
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

export function normalizeBootSnapshot(raw: unknown): DesktopRuntimeBootSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return CORRUPT_BOOT_SNAPSHOT_ERROR
  }
  const record = raw as Record<string, unknown>
  // Native runtime boot stream strictly owns runtime preparation; legacy native shells
  // emitting stray "starting" collapse to "ready" so Web's localStage owns launch.
  // Any missing or unknown/corrupt phase fails closed into a retryable error snapshot.
  let phase: NativeRuntimeBootPhase
  if (isNativeBootPhase(record.phase)) {
    phase = record.phase
  } else if (record.phase === "starting") {
    phase = "ready"
  } else {
    return CORRUPT_BOOT_SNAPSHOT_ERROR
  }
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
  const errorMessage =
    typeof record.errorMessage === "string" && record.errorMessage.trim().length > 0
      ? record.errorMessage.trim()
      : null
  const retryable = record.retryable === true || phase === "error"
  return {
    phase,
    downloadedBytes: clampedDownloaded,
    totalBytes,
    errorMessage,
    retryable,
  }
}

function snapshotsEqual(a: DesktopRuntimeBootSnapshot, b: DesktopRuntimeBootSnapshot): boolean {
  return (
    a.phase === b.phase
    && a.downloadedBytes === b.downloadedBytes
    && a.totalBytes === b.totalBytes
    && a.errorMessage === b.errorMessage
    && a.retryable === b.retryable
  )
}

function commitSnapshot(
  next: DesktopRuntimeBootSnapshot,
  options?: {
    allowReset?: boolean
    source?: NativeBootSnapshotSource
    blockingState?: DesktopNativeBootBlockingState
  },
): void {
  let effective = next
  if (!options?.allowReset && effective.phase !== "error" && currentSnapshot.phase !== "error") {
    // Keep phase and downloadedBytes monotonically non-decreasing within a single boot attempt
    // so mirror fallback retries or stale snapshots never jump the progress bar backward.
    if (BOOT_PHASE_RANK[effective.phase] < BOOT_PHASE_RANK[currentSnapshot.phase]) {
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
  if (effective.phase === "ready" || options?.allowReset) {
    lastBootIpcFailureReason = null
  }
  if (effective.phase !== "error") {
    lastNativeBootBlockingState = null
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
  if (effective.phase === "error") {
    if (effective === CORRUPT_BOOT_SNAPSHOT_ERROR) {
      const stallStage = options?.source ?? "boot_channel"
      lastNativeBootBlockingState = { probeReason: "corrupt_boot_snapshot", stallStage }
      if (!isBootBrowserOffline()) {
        reportDesktopBootClientError(`Desktop runtime boot corrupt snapshot (${stallStage})`, {
          kind: "native_boot_failed",
          code: "corrupt_boot_snapshot",
          state: { probeReason: "corrupt_boot_snapshot", stallStage },
        })
      }
    } else if (options?.blockingState) {
      lastNativeBootBlockingState = options.blockingState
    } else {
      lastNativeBootBlockingState = {
        probeReason: isBootBrowserOffline() ? "offline" : "native_error",
        stallStage: "native_boot",
      }
    }
  }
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
    retryInFlight = null
    retrySeq += 1
    const elapsedMs =
      bootAttemptStartedAt > 0
        ? Date.now() - bootAttemptStartedAt
        : BOOT_NON_TERMINAL_WATCHDOG_MS
    recordBootIpcFailure("ipc_timeout", {
      code: "ipc_watchdog_timeout",
      message: "Desktop runtime boot watchdog timed out",
      stallStage: "boot_watchdog",
      elapsedMs,
    })
    commitSnapshot(makeCurrentRetryableErrorSnapshot(), {
      blockingState: { probeReason: "ipc_watchdog_timeout", stallStage: "boot_watchdog" },
    })
  }, BOOT_NON_TERMINAL_WATCHDOG_MS)
}

function detachActiveChannel(): void {
  clearStatusPollTimer()
  clearWatchdogTimer()
  bootAttemptStartedAt = 0
  retryInFlight = null
  retrySeq += 1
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
  let lastProgressAt = startedAt

  const pollOnce = () => {
    if (generation !== connectGeneration || refCount <= 0 || bootOutdated) return
    const beforeVersion = snapshotVersion
    void tauriInvoke<unknown>("desktop_runtime_boot_status")
      .then((snap) => {
        if (generation !== connectGeneration || refCount <= 0) return
        const prevPhase = currentSnapshot.phase
        const prevBytes = currentSnapshot.downloadedBytes
        const normalized = normalizeBootSnapshot(snap)
        if (snapshotVersion === beforeVersion || !isTerminalBootPhase(currentSnapshot.phase)) {
          commitSnapshot(normalized, { source: "boot_status_poll" })
        }
        if (isTerminalBootPhase(currentSnapshot.phase)) {
          clearStatusPollTimer()
          return
        }
        const now = Date.now()
        if (currentSnapshot.phase !== prevPhase || currentSnapshot.downloadedBytes !== prevBytes) {
          lastProgressAt = now
        }
        if (
          now - lastProgressAt >= BOOT_STATUS_POLL_STALL_MS
          || now - startedAt >= BOOT_STATUS_POLL_MAX_MS
        ) {
          clearStatusPollTimer()
          clearWatchdogTimer()
          recordBootIpcFailure("ipc_timeout", {
            code: "ipc_poll_timeout",
            message: "Desktop runtime boot status poll timed out",
            stallStage: "boot_status_poll",
            elapsedMs: now - startedAt,
          })
          commitSnapshot(makeCurrentRetryableErrorSnapshot(), {
            blockingState: { probeReason: "ipc_poll_timeout", stallStage: "boot_status_poll" },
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
        const reason = classifyBootIpcError(statusErr)
        recordBootIpcFailure(reason)
        commitSnapshot(makeCurrentRetryableErrorSnapshot(), {
          blockingState: { probeReason: reason, stallStage: "boot_status_poll" },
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
  bootAttemptStartedAt = Date.now()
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
      commitSnapshot(normalizeBootSnapshot(payload), { source: "boot_channel" })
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
          commitSnapshot(normalizeBootSnapshot(res?.snapshot), { source: "boot_listen" })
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
        recordBootIpcFailure(classifyBootIpcError(error))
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
    primeDesktopShellVersion()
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

export function isDesktopRuntimeBootShellIncompatible(): boolean {
  return bootOutdated
}

export function getDesktopRuntimeBootSnapshot(): DesktopRuntimeBootSnapshot {
  if (!isDesktopBootRuntime() || bootOutdated) return READY_SNAPSHOT
  return currentSnapshot
}

export function retryDesktopRuntimeBootNative(): Promise<DesktopRuntimeBootSnapshot> {
  if (!isDesktopBootRuntime() || bootOutdated) {
    commitSnapshot(READY_SNAPSHOT)
    return Promise.resolve(READY_SNAPSHOT)
  }
  if (retryInFlight) return retryInFlight
  const retryGen = connectGeneration
  const myRetrySeq = ++retrySeq
  clearStatusPollTimer()
  bootAttemptStartedAt = Date.now()
  commitSnapshot(INITIAL_CHECKING_SNAPSHOT, { allowReset: true })
  armNonTerminalWatchdog(retryGen)
  const retryVersion = snapshotVersion
  let run: Promise<DesktopRuntimeBootSnapshot> | null = null
  const isStaleRetry = () => retryGen !== connectGeneration || myRetrySeq !== retrySeq || retryInFlight !== run
  run = (async (): Promise<DesktopRuntimeBootSnapshot> => {
    try {
      const res = await tauriInvoke<unknown>("desktop_runtime_boot_retry")
      if (isStaleRetry()) return getDesktopRuntimeBootSnapshot()
      const normalized = normalizeBootSnapshot(res)
      if (snapshotVersion === retryVersion) {
        commitSnapshot(normalized, { source: "boot_retry" })
      }
      if (activeChannel === null && refCount > 0 && !isTerminalBootPhase(currentSnapshot.phase)) {
        startBoundedStatusPolling(retryGen)
      }
      return currentSnapshot
    } catch (error: unknown) {
      if (isStaleRetry()) return getDesktopRuntimeBootSnapshot()
      if (isOutdatedNativeError(error)) {
        bootOutdated = true
        commitSnapshot(READY_SNAPSHOT)
        return READY_SNAPSHOT
      }
      const reason = classifyBootIpcError(error)
      recordBootIpcFailure(reason)
      if (snapshotVersion === retryVersion) {
        commitSnapshot(makeCurrentRetryableErrorSnapshot(), {
          blockingState: { probeReason: reason, stallStage: "boot_retry" },
        })
      }
      return currentSnapshot
    } finally {
      if (retryInFlight === run) retryInFlight = null
    }
  })()
  retryInFlight = run
  return run
}

/**
 * Emit a strictly 0-PII Desktop runtime boot telemetry event, explicitly excluding global
 * breadcrumbs so unrelated route/session breadcrumbs can never leak into boot reports.
 */
export function reportDesktopBootClientError(
  message: string,
  options: Omit<ReportClientErrorOptions, "boundary" | "noStack" | "breadcrumbs">,
): boolean {
  const shellVersion = options.state?.shellVersion ?? getCachedDesktopShellVersion()
  const state = shellVersion
    ? { ...options.state, shellVersion }
    : options.state
  return reportClientError(message, {
    ...options,
    ...(state !== undefined ? { state } : {}),
    boundary: "desktop_runtime_boot",
    noStack: true,
    breadcrumbs: [],
  })
}

type DaemonStartupBootPathSource = "cache" | "reg" | "powershell" | "skipped"

export interface DesktopBootReceiptTiming {
  pathRefreshMs: number
  pathSource: DaemonStartupBootPathSource
  discoveryTotalMs: number
  healthyCount: number
  slowestProbeId: string
  slowestProbeMs: number
}

const BOOT_PATH_SOURCE_SET = new Set<string>(["cache", "reg", "powershell", "skipped"])
const BOOT_PROBE_ID_SET = new Set<string>([
  "none",
  "claude",
  "codex-app",
  "codex-cli",
  "cursor",
  "devin",
  "grok",
  "opencode",
  "pi",
  "agy",
  "qoder",
  "copilot",
  "cursor-sdk",
  "pi-durable",
])

function clampBootTimingInt(value: unknown, max: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(max, Math.round(value))
    : 0
}

export function sanitizeDaemonStartupBootTiming(raw: unknown): DesktopBootReceiptTiming | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.pathSource !== "string" || !BOOT_PATH_SOURCE_SET.has(r.pathSource)) return undefined
  const slowestProbeId = typeof r.slowestProbeId === "string" && BOOT_PROBE_ID_SET.has(r.slowestProbeId)
    ? r.slowestProbeId
    : "none"
  return {
    pathRefreshMs: clampBootTimingInt(r.pathRefreshMs, 86_400_000),
    pathSource: r.pathSource as DaemonStartupBootPathSource,
    discoveryTotalMs: clampBootTimingInt(r.discoveryTotalMs, 86_400_000),
    healthyCount: clampBootTimingInt(r.healthyCount, 128),
    slowestProbeId,
    slowestProbeMs: clampBootTimingInt(r.slowestProbeMs, 86_400_000),
  }
}

export function reportExternalBridgeReused(durationMs: number): boolean {
  return reportDesktopBootClientError("Desktop reused running external daemon bridge", {
    kind: "external_bridge_reused",
    code: "external_bridge_reused",
    force: true,
    state: {
      installSource: "external",
      durationMs: clampBootTimingInt(durationMs, 86_400_000),
    },
  })
}

export function reportDesktopBootTiming(params: {
  bootKind: "first_pair" | "restart"
  bootTotalMs: number
  bootTiming?: DesktopBootReceiptTiming
}): boolean {
  const bootKind = params.bootKind === "first_pair" ? "first_pair" : "restart"
  const bootTotalMs = clampBootTimingInt(params.bootTotalMs, 86_400_000)
  const daemonTiming = sanitizeDaemonStartupBootTiming(params.bootTiming)
  return reportDesktopBootClientError("Desktop boot completed", {
    kind: "boot_timing",
    code: bootKind,
    force: true,
    state: {
      bootKind,
      bootTotalMs,
      ...(daemonTiming ?? {}),
    },
  })
}

/**
 * Strictly monotonic progress scale across Logo boot phases:
 * checking (0%) -> downloading (4%..72%, 25% indeterminate) -> verifying (76%)
 * -> starting (asymptotic 80%..95%, strictly < 100%) -> ready (100%).
 */
export function resolveBootProgressScale(
  phase: DesktopRuntimeBootPhase,
  downloadedBytes: number,
  totalBytes: number | null,
  startingElapsedMs = 0,
): number {
  switch (phase) {
    case "downloading":
      if (totalBytes !== null && Number.isFinite(totalBytes) && totalBytes > 0) {
        const ratio = Math.min(1, Math.max(0, downloadedBytes / totalBytes))
        return Math.min(0.72, Math.max(0.04, ratio * 0.72))
      }
      return 0.25
    case "verifying":
      return 0.76
    case "starting": {
      const safeMs = Number.isNaN(startingElapsedMs) ? 0 : Math.max(0, startingElapsedMs)
      const elapsedSec = Number.isFinite(safeMs) ? safeMs / 1000 : Number.POSITIVE_INFINITY
      return Math.min(0.95, 0.8 + 0.15 * (1 - Math.exp(-elapsedSec / 12)))
    }
    case "ready":
      return 1
    case "checking":
    case "error":
      return 0
  }
}

export function shouldShowBootProgressShimmer(params: {
  phase: DesktopRuntimeBootPhase
  totalBytes?: number | null
  paused?: boolean
}): boolean {
  if (params.paused || params.phase === "error") return false
  if (params.phase === "verifying" || params.phase === "starting") return true
  if (params.phase === "downloading" && (params.totalBytes === null || params.totalBytes === undefined)) {
    return true
  }
  return false
}

function resolveStartingDetail(
  startingStage?: DesktopRuntimeStartingStage | null,
  startingElapsedMs = 0,
): string | null {
  const safeMs = Number.isFinite(startingElapsedMs) && startingElapsedMs > 0 ? startingElapsedMs : 0
  if (startingStage === "start_local") {
    return safeMs >= 2_500 ? m.community_onboarding_desktop_boot_connecting() : null
  }
  if (startingStage === "auto_pair") {
    if (safeMs >= 10_000) return m.community_onboarding_desktop_boot_almost_ready()
    if (safeMs >= 3_000) return m.community_onboarding_desktop_boot_checking_tools()
    return m.community_onboarding_desktop_boot_setting_up()
  }
  return null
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
  startingStage?: DesktopRuntimeStartingStage | null
  startingElapsedMs?: number
}): { title: string | null; detail: string | null } {
  switch (params.phase) {
    case "checking":
      return {
        title: params.checkingRevealed ? m.community_onboarding_desktop_boot_preparing() : null,
        detail: null,
      }
    case "downloading":
      return {
        title: m.community_onboarding_desktop_boot_downloading(),
        detail: null,
      }
    case "verifying":
      return {
        title: m.community_onboarding_desktop_boot_verifying(),
        detail: null,
      }
    case "starting":
      return {
        title: m.community_onboarding_desktop_boot_starting(),
        detail: resolveStartingDetail(params.startingStage, params.startingElapsedMs),
      }
    case "error":
      return {
        title: m.community_onboarding_desktop_boot_error_title(),
        detail: params.offline
          ? m.community_onboarding_desktop_boot_offline()
          : (params.errorMessage?.trim() || m.errors_view_recovery_check_connection()),
      }
    case "ready":
      return { title: null, detail: null }
  }
}

function hasBootRetryReloadTarget(targetKey: string): boolean {
  if (bootRetryReloadTargets.has(targetKey)) return true
  try {
    return sessionStorage.getItem(BOOT_RETRY_WEB_RELOAD_STORAGE_KEY) === targetKey
  } catch {
    return false
  }
}

function recordBootRetryReloadTarget(targetKey: string): void {
  bootRetryReloadTargets.add(targetKey)
  try {
    sessionStorage.setItem(BOOT_RETRY_WEB_RELOAD_STORAGE_KEY, targetKey)
  } catch {}
}

async function readWaitingServiceWorker(timeoutMs: number): Promise<ServiceWorker | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null
    const sw = navigator.serviceWorker
    if (!sw || typeof sw.getRegistration !== "function") return null
    const registration = await Promise.race([
      Promise.resolve(sw.getRegistration()),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
      }),
    ])
    return registration?.waiting ?? null
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function reloadIfNewerDocumentAvailable(
  timeoutMs = BOOT_RETRY_WEB_RELOAD_MAX_TIMEOUT_MS,
): Promise<boolean> {
  const startEpoch = getBusinessDocumentReloadEpoch()
  if (startEpoch === null) return false
  let origin: string
  try {
    origin = new URL(window.location.href).origin
  } catch {
    return false
  }
  const boundedTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(BOOT_RETRY_WEB_RELOAD_MAX_TIMEOUT_MS, Math.floor(timeoutMs))
      : BOOT_RETRY_WEB_RELOAD_MAX_TIMEOUT_MS
  const controller = typeof AbortController === "function" ? new AbortController() : null
  const timer = setTimeout(() => controller?.abort(), boundedTimeoutMs)
  let waitingSw: ServiceWorker | null = null
  let live: LiveWebVersion | null = null
  try {
    const [foundWaiting, fetchedLive] = await Promise.all([
      readWaitingServiceWorker(boundedTimeoutMs),
      fetchLiveVersion(origin, boundedTimeoutMs, controller?.signal).catch(() => null),
    ])
    waitingSw = foundWaiting
    live = fetchedLive
  } finally {
    clearTimeout(timer)
  }
  if (getBusinessDocumentReloadEpoch() !== startEpoch) return false
  const hasNewerBuild =
    live !== null
    && (live.schemaVersion > BUSINESS_SCHEMA_VERSION
      || (live.schemaVersion === BUSINESS_SCHEMA_VERSION && live.buildId !== WEB_BUILD_ID))
  if (!hasNewerBuild && !waitingSw) return false
  const targetKey =
    hasNewerBuild && live
      ? `${live.schemaVersion}:${live.buildId}`
      : `waiting_sw:${WEB_BUILD_ID}`
  const marker =
    hasNewerBuild && live
      ? businessUpdateMarker(live.schemaVersion, live.buildId)
      : targetKey
  if (hasBootRetryReloadTarget(targetKey)) return false
  if (!evaluateBudget(marker).allowed) return false
  recordBootRetryReloadTarget(targetKey)
  if (waitingSw) {
    try {
      waitingSw.postMessage({ type: "SKIP_WAITING" })
    } catch {}
  }
  return reloadForLatestDocument()
}

export function resetDesktopRuntimeBootForTest(): void {
  connectGeneration += 1
  shellVersionResetEpoch += 1
  detachActiveChannel()
  refCount = 0
  bootOutdated = false
  snapshotVersion = 0
  cachedShellVersion = null
  shellVersionProbeStarted = false
  lastBootIpcFailureReason = null
  lastNativeBootBlockingState = null
  bootRetryReloadTargets.clear()
  currentSnapshot = INITIAL_CHECKING_SNAPSHOT
  listeners.clear()
}
