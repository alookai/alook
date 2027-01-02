import {
  CLIENT_ERROR_MAX_BREADCRUMBS,
  CLIENT_ERROR_MAX_CAUSE_LENGTH,
  CLIENT_ERROR_MAX_MESSAGE_LENGTH,
  CLIENT_ERROR_NAME_RE,
  computeClientErrorFingerprint,
  redactClientErrorText,
  sanitizeClientErrorAssetPath,
  sanitizeClientErrorBreadcrumb,
  sanitizeClientErrorComponentStack,
  sanitizeClientErrorDigest,
  sanitizeClientErrorEndpoint,
  sanitizeClientErrorRoute,
  sanitizeClientErrorSlug,
  sanitizeClientErrorStack,
  type BootIpcFailureReason,
  type ClientErrorEventInput,
  type ClientErrorKind,
  type ClientErrorPlatform,
  type ClientErrorState,
  type MobilePushWakeOutcome,
  type MobilePushWakeSource,
  type NotifPipelineOutcome,
  type NotifPipelineStage,
} from "./client-core"
import { collectorState } from "./collector-state"

export {
  buildClientErrorEvent,
  CLIENT_ERROR_MAX_ASSET_PATH_LENGTH,
  CLIENT_ERROR_MAX_BREADCRUMB_LENGTH,
  CLIENT_ERROR_MAX_BREADCRUMBS,
  CLIENT_ERROR_MAX_CAUSE_LENGTH,
  CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES,
  CLIENT_ERROR_MAX_COMPONENT_FRAME_LENGTH,
  CLIENT_ERROR_MAX_COMPONENT_STACK_FRAMES,
  CLIENT_ERROR_MAX_ENDPOINT_LENGTH,
  CLIENT_ERROR_MAX_FRAME_LENGTH,
  CLIENT_ERROR_MAX_MESSAGE_LENGTH,
  CLIENT_ERROR_MAX_STACK_FRAMES,
  computeClientErrorFingerprint,
  extractSafeErrorFields,
  redactClientErrorText,
  resolveClientErrorPlatform,
  sanitizeClientErrorAssetPath,
  sanitizeClientErrorBreadcrumb,
  sanitizeClientErrorComponentStack,
  sanitizeClientErrorDigest,
  sanitizeClientErrorEndpoint,
  sanitizeClientErrorRoute,
  sanitizeClientErrorSlug,
  sanitizeClientErrorStack,
  serializeBoundedClientErrorBatch,
  type BootIpcFailureReason,
  type BuildClientErrorContext,
  type ClientErrorEventInput,
  type ClientErrorKind,
  type ClientErrorPlatform,
  type ClientErrorState,
  type MobilePushWakeOutcome,
  type MobilePushWakeSource,
  type NotifPipelineOutcome,
  type NotifPipelineStage,
  type SafeExtractedErrorFields,
} from "./client-core"

export const CLIENT_ERROR_PLATFORMS = [
  "web",
  "desktop_macos",
  "desktop_windows",
  "desktop_linux",
  "ios",
  "android",
] as const satisfies readonly ClientErrorPlatform[]

export const NATIVE_CLIENT_ERROR_PLATFORMS = [
  "desktop_macos",
  "desktop_windows",
  "desktop_linux",
  "ios",
  "android",
] as const satisfies readonly ClientErrorPlatform[]

export const CLIENT_ERROR_KINDS = [
  "js_error",
  "unhandled_rejection",
  "react_boundary",
  "chunk_load",
  "sw_update_failed",
  "boot_stall",
  "ui_load_failed",
  "ui_retry",
  "agent_runtime_error",
  "sync_online_reconciled",
  "boot_timing",
  "webview_terminated",
  "rust_panic",
  "native_exception",
  "native_boot_failed",
  "updater_failed",
  "daemon_lifecycle_event",
  "daemon_update_outcome",
  "external_bridge_reused",
  "api_request_failed",
  "mobile_push_wake",
  "notification_pipeline",
] as const satisfies readonly ClientErrorKind[]

export const LOW_SEVERITY_CLIENT_ERROR_KINDS = [
  "agent_runtime_error",
  "sync_online_reconciled",
  "boot_timing",
  "daemon_lifecycle_event",
  "daemon_update_outcome",
  "external_bridge_reused",
  "mobile_push_wake",
  "notification_pipeline",
] as const satisfies readonly ClientErrorKind[]

export const NOTIF_PIPELINE_STAGES = [
  "permission",
  "register",
  "present",
  "tap",
  "dismiss",
  "badge",
  "direct_reply",
] as const satisfies readonly NotifPipelineStage[]

export const NOTIF_PIPELINE_OUTCOMES = [
  "ok",
  "suppressed",
  "denied",
  "error",
  "timeout",
  "stale",
] as const satisfies readonly NotifPipelineOutcome[]

const NOTIF_PIPELINE_STAGE_SET = new Set<string>(NOTIF_PIPELINE_STAGES)
const NOTIF_PIPELINE_OUTCOME_SET = new Set<string>(NOTIF_PIPELINE_OUTCOMES)

export const MOBILE_PUSH_WAKE_SOURCES = [
  "channel",
  "resume",
  "visibility",
  "mount",
  "online",
] as const satisfies readonly MobilePushWakeSource[]

export const MOBILE_PUSH_WAKE_OUTCOMES = [
  "navigated",
  "viewer_mismatch",
  "aborted",
  "peek_failed",
  "navigate_failed",
  "ack_failed",
] as const satisfies readonly MobilePushWakeOutcome[]

const MOBILE_PUSH_WAKE_SOURCE_SET = new Set<string>(MOBILE_PUSH_WAKE_SOURCES)
const MOBILE_PUSH_WAKE_OUTCOME_SET = new Set<string>(MOBILE_PUSH_WAKE_OUTCOMES)

export const DAEMON_UPDATE_OUTCOMES = ["updated", "failed", "rolled_back", "timed_out"] as const
export const DAEMON_INSTALL_SOURCES = ["external", "managed"] as const
export const BOOT_IPC_FAILURE_REASONS = [
  "ipc_acl_denied",
  "ipc_command_not_found",
  "ipc_timeout",
  "ipc_unknown",
] as const satisfies readonly BootIpcFailureReason[]

const DAEMON_UPDATE_OUTCOME_SET = new Set<string>(DAEMON_UPDATE_OUTCOMES)
const DAEMON_INSTALL_SOURCE_SET = new Set<string>(DAEMON_INSTALL_SOURCES)
const BOOT_IPC_FAILURE_REASON_SET = new Set<string>(BOOT_IPC_FAILURE_REASONS)

const LOW_SEVERITY_CLIENT_ERROR_KIND_SET = new Set<ClientErrorKind>(LOW_SEVERITY_CLIENT_ERROR_KINDS)

export function isLowSeverityClientErrorKind(kind: ClientErrorKind): boolean {
  return LOW_SEVERITY_CLIENT_ERROR_KIND_SET.has(kind)
}

export const BOOT_TIMING_KINDS = ["first_pair", "restart"] as const
export const BOOT_PATH_SOURCES = ["cache", "reg", "powershell", "skipped"] as const
export const BOOT_PROBE_IDS = [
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
] as const

const BOOT_TIMING_KIND_SET = new Set<string>(BOOT_TIMING_KINDS)
const BOOT_PATH_SOURCE_SET = new Set<string>(BOOT_PATH_SOURCES)
const BOOT_PROBE_ID_SET = new Set<string>(BOOT_PROBE_IDS)

export const NATIVE_CLIENT_ERROR_KINDS = [
  "webview_terminated",
  "rust_panic",
  "native_exception",
  "native_boot_failed",
  "updater_failed",
  "daemon_lifecycle_event",
  "notification_pipeline",
] as const satisfies readonly ClientErrorKind[]

export const CLIENT_ERROR_NATIVE_CLIENT_HEADER = "X-Alook-Client"
export const CLIENT_ERROR_NATIVE_CLIENT_VALUE = "native"
export const CLIENT_ERROR_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,24})?$/

export const CLIENT_ERROR_MAX_BATCH_EVENTS = 5
export const CLIENT_ERROR_MAX_REQUEST_BYTES = 8 * 1024
export const CLIENT_ERROR_MAX_INDEX_BYTES = 96

const AGENT_TOKEN_RE = /^[a-z0-9_]{2,16}(?:\/[1-9]\d{0,2})?$/
const NATIVE_CRASH_SIGNAL_RE = /\bsignal=(\d{1,3})\b/
const NATIVE_CRASH_EXC_RE = /\bexc=(\d{1,3})\b/
const NATIVE_CRASH_FRAME_RE =
  /^([A-Za-z0-9][A-Za-z0-9._-]{0,47})(?:\s+\[[0-9A-Fa-f-]{16,40}\])?\s+\+0x([0-9a-fA-F]{1,12})$/
const NATIVE_APP_BINARY_RE =
  /^alook(?:[-._][a-z0-9._-]+|liveactivityextension|notificationserviceextension|shareextension)?$/i
const SAFE_CRASH_DETAIL_RE = /^[A-Za-z0-9._:+-]{1,64}$/

export interface NormalizedClientErrorEvent {
  platform: ClientErrorPlatform
  browser: string
  os: string
  kind: ClientErrorKind
  appVersion: string
  webBuildId: string
  schemaVersion: number
  surface: string
  boundary: string
  fingerprint: string
  name: string
  code: string
  message: string
  stack: string[]
  componentStack?: string[]
  breadcrumbs: string[]
  state?: ClientErrorState
}

export interface ClientErrorWaeDataPoint {
  indexes: [string]
  blobs: string[]
  doubles: number[]
}

function clampInt(v: unknown, max: number): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? Math.min(v, max) : undefined
}

function sanitizeAgentToken(raw: string | undefined): string {
  return typeof raw === "string" && AGENT_TOKEN_RE.test(raw) ? raw : "other"
}

export function normalizeClientErrorEvent(
  input: ClientErrorEventInput,
  serverAgent?: { browser?: string; os?: string },
): NormalizedClientErrorEvent {
  const appVersion = typeof input.appVersion === "string" && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,23}$/.test(input.appVersion) ? input.appVersion : ""
  const webBuildId = typeof input.webBuildId === "string" && /^[\w.-]{1,48}$/.test(input.webBuildId) ? input.webBuildId : ""
  const schemaVersion = clampInt(input.schemaVersion, 999_999) ?? 0
  const surface = sanitizeClientErrorRoute(input.surface)
  const boundary = sanitizeClientErrorSlug(input.boundary)
  const name = typeof input.name === "string" && CLIENT_ERROR_NAME_RE.test(input.name) ? input.name : "Error"
  const code = sanitizeClientErrorSlug(input.code)
  const message = redactClientErrorText(input.message, CLIENT_ERROR_MAX_MESSAGE_LENGTH)
  const stack = sanitizeClientErrorStack(input.stack)
  const componentStack = sanitizeClientErrorComponentStack(input.componentStack)
  const breadcrumbs = Array.isArray(input.breadcrumbs)
    ? input.breadcrumbs.slice(-CLIENT_ERROR_MAX_BREADCRUMBS).map(sanitizeClientErrorBreadcrumb).filter(Boolean)
    : []
  const rawState = input.state
  const state: ClientErrorState = {}
  if (rawState) {
    if (typeof rawState.swState === "string" && /^[a-z0-9_-]{1,24}$/.test(rawState.swState)) state.swState = rawState.swState
    if (typeof rawState.online === "boolean") state.online = rawState.online
    if (typeof rawState.visibilityState === "string" && /^(?:visible|hidden|prerender|unloaded)$/.test(rawState.visibilityState)) state.visibilityState = rawState.visibilityState
    const recoveryAttempt = clampInt(rawState.recoveryAttempt, 999)
    if (recoveryAttempt !== undefined) state.recoveryAttempt = recoveryAttempt
    const expectedSchemaVersion = clampInt(rawState.expectedSchemaVersion, 999_999)
    if (expectedSchemaVersion !== undefined) state.expectedSchemaVersion = expectedSchemaVersion
    if (typeof rawState.availableBuildId === "string" && /^[\w.-]{1,48}$/.test(rawState.availableBuildId)) state.availableBuildId = rawState.availableBuildId
    const elapsedMs = clampInt(rawState.elapsedMs, 86_400_000)
    if (elapsedMs !== undefined) state.elapsedMs = elapsedMs
    if (typeof rawState.stallStage === "string" && /^[a-z0-9_:-]{1,32}$/.test(rawState.stallStage)) state.stallStage = rawState.stallStage
    const assetPath = sanitizeClientErrorAssetPath(rawState.assetPath)
    if (assetPath) state.assetPath = assetPath
    const digest = sanitizeClientErrorDigest(rawState.digest)
    if (digest) state.digest = digest
    const cause = redactClientErrorText(rawState.cause, CLIENT_ERROR_MAX_CAUSE_LENGTH)
    if (cause) state.cause = cause
    const httpStatus = clampInt(rawState.httpStatus, 599)
    if (httpStatus !== undefined) state.httpStatus = httpStatus
    const endpoint = sanitizeClientErrorEndpoint(rawState.endpoint)
    if (endpoint) state.endpoint = endpoint
    if (typeof rawState.isJson === "boolean") state.isJson = rawState.isJson
    if (typeof rawState.probeReason === "string" && /^[a-z0-9_]{1,24}$/.test(rawState.probeReason)) state.probeReason = rawState.probeReason
    if (typeof rawState.bootKind === "string" && BOOT_TIMING_KIND_SET.has(rawState.bootKind)) {
      state.bootKind = rawState.bootKind as (typeof BOOT_TIMING_KINDS)[number]
    }
    const pathRefreshMs = clampInt(rawState.pathRefreshMs, 86_400_000)
    if (pathRefreshMs !== undefined) state.pathRefreshMs = pathRefreshMs
    if (typeof rawState.pathSource === "string" && BOOT_PATH_SOURCE_SET.has(rawState.pathSource)) {
      state.pathSource = rawState.pathSource as (typeof BOOT_PATH_SOURCES)[number]
    }
    const discoveryTotalMs = clampInt(rawState.discoveryTotalMs, 86_400_000)
    if (discoveryTotalMs !== undefined) state.discoveryTotalMs = discoveryTotalMs
    const healthyCount = clampInt(rawState.healthyCount, 128)
    if (healthyCount !== undefined) state.healthyCount = healthyCount
    if (typeof rawState.slowestProbeId === "string" && BOOT_PROBE_ID_SET.has(rawState.slowestProbeId)) {
      state.slowestProbeId = rawState.slowestProbeId
    }
    const slowestProbeMs = clampInt(rawState.slowestProbeMs, 86_400_000)
    if (slowestProbeMs !== undefined) state.slowestProbeMs = slowestProbeMs
    const bootTotalMs = clampInt(rawState.bootTotalMs, 86_400_000)
    if (bootTotalMs !== undefined) state.bootTotalMs = bootTotalMs
    if (typeof rawState.updateOutcome === "string" && DAEMON_UPDATE_OUTCOME_SET.has(rawState.updateOutcome)) {
      state.updateOutcome = rawState.updateOutcome as (typeof DAEMON_UPDATE_OUTCOMES)[number]
    }
    if (typeof rawState.installSource === "string" && DAEMON_INSTALL_SOURCE_SET.has(rawState.installSource)) {
      state.installSource = rawState.installSource as (typeof DAEMON_INSTALL_SOURCES)[number]
    }
    if (typeof rawState.fromVersion === "string" && CLIENT_ERROR_SEMVER_RE.test(rawState.fromVersion)) {
      state.fromVersion = rawState.fromVersion
    }
    if (typeof rawState.toVersion === "string" && CLIENT_ERROR_SEMVER_RE.test(rawState.toVersion)) {
      state.toVersion = rawState.toVersion
    }
    const durationMs = clampInt(rawState.durationMs, 86_400_000)
    if (durationMs !== undefined) state.durationMs = durationMs
    if (typeof rawState.shellVersion === "string" && CLIENT_ERROR_SEMVER_RE.test(rawState.shellVersion)) {
      state.shellVersion = rawState.shellVersion
    }
    if (typeof rawState.ipcFailureReason === "string" && BOOT_IPC_FAILURE_REASON_SET.has(rawState.ipcFailureReason)) {
      state.ipcFailureReason = rawState.ipcFailureReason as BootIpcFailureReason
    }
    if (
      typeof rawState.wakeSource === "string"
      && MOBILE_PUSH_WAKE_SOURCE_SET.has(rawState.wakeSource)
    ) {
      state.wakeSource = rawState.wakeSource as MobilePushWakeSource
    }
    if (
      typeof rawState.wakeOutcome === "string"
      && MOBILE_PUSH_WAKE_OUTCOME_SET.has(rawState.wakeOutcome)
    ) {
      state.wakeOutcome = rawState.wakeOutcome as MobilePushWakeOutcome
    }
    if (
      typeof rawState.notifStage === "string"
      && NOTIF_PIPELINE_STAGE_SET.has(rawState.notifStage)
    ) {
      state.notifStage = rawState.notifStage as NotifPipelineStage
    }
    if (
      typeof rawState.notifOutcome === "string"
      && NOTIF_PIPELINE_OUTCOME_SET.has(rawState.notifOutcome)
    ) {
      state.notifOutcome = rawState.notifOutcome as NotifPipelineOutcome
    }
  }
  const hasState = Object.keys(state).length > 0
  const fingerprint = typeof input.fingerprint === "string" && /^[a-z0-9_-]{4,48}$/.test(input.fingerprint)
    ? input.fingerprint
    : computeClientErrorFingerprint({ kind: input.kind, boundary, name, code, surface, frame: stack[0], message })

  return {
    platform: input.platform,
    browser: sanitizeAgentToken(serverAgent?.browser),
    os: sanitizeAgentToken(serverAgent?.os),
    kind: input.kind,
    appVersion,
    webBuildId,
    schemaVersion,
    surface,
    boundary,
    fingerprint,
    name,
    code,
    message,
    stack,
    ...(componentStack.length > 0 ? { componentStack } : {}),
    breadcrumbs,
    ...(hasState ? { state } : {}),
  }
}

function parseSafeNativeCrashFrame(raw: string): { bin: string; offset: string } | null {
  const match = NATIVE_CRASH_FRAME_RE.exec(raw.trim())
  if (!match) return null
  const bin = match[1]!
  if (bin.includes("..")) return null
  return { bin, offset: match[2]!.toLowerCase() }
}

function formatNativeCrashWaeDetail(e: NormalizedClientErrorEvent): string {
  const prefixParts: string[] = []
  const sigMatch = NATIVE_CRASH_SIGNAL_RE.exec(e.message)
  if (sigMatch) prefixParts.push(`sig${sigMatch[1]}`)
  const excMatch = NATIVE_CRASH_EXC_RE.exec(e.message)
  if (excMatch) prefixParts.push(`exc${excMatch[1]}`)

  let chosenFrame: { bin: string; offset: string } | null = null
  for (const rawFrame of e.stack) {
    const parsed = parseSafeNativeCrashFrame(rawFrame)
    if (!parsed) continue
    if (NATIVE_APP_BINARY_RE.test(parsed.bin)) {
      chosenFrame = parsed
      break
    }
    if (!chosenFrame) chosenFrame = parsed
  }

  const prefix = prefixParts.join(":")
  let detail = prefix
  if (chosenFrame) {
    const offSuffix = `+0x${chosenFrame.offset}`
    const sep = prefix ? ":" : ""
    const binBudget = 64 - prefix.length - sep.length - offSuffix.length
    if (binBudget >= 1) {
      detail = `${prefix}${sep}${chosenFrame.bin.slice(0, binBudget)}${offSuffix}`
    }
  }
  const bounded = detail.slice(0, 64)
  return SAFE_CRASH_DETAIL_RE.test(bounded) ? bounded : ""
}

export function toClientErrorWaeDataPoint(e: NormalizedClientErrorEvent): ClientErrorWaeDataPoint {
  const point: ClientErrorWaeDataPoint = {
    indexes: [`${e.platform}:${e.appVersion || "unknown"}:${e.kind}`.slice(0, CLIENT_ERROR_MAX_INDEX_BYTES)],
    blobs: [
      e.platform,
      e.appVersion,
      e.webBuildId,
      String(e.schemaVersion),
      e.surface,
      e.kind,
      e.boundary,
      e.fingerprint,
      e.name,
      e.code,
      e.state?.swState ?? "",
      e.browser || "other",
      e.os || "other",
    ],
    doubles: [1, e.state?.bootTotalMs ?? e.state?.discoveryTotalMs ?? e.state?.recoveryAttempt ?? 0],
  }
  if (e.kind === "daemon_update_outcome" || e.kind === "external_bridge_reused") {
    point.blobs.push(e.state?.updateOutcome ?? "", e.state?.installSource ?? "")
    point.doubles.push(e.state?.durationMs ?? 0)
  } else if (e.kind === "mobile_push_wake") {
    point.blobs.push("", "", e.state?.wakeSource ?? "", e.state?.wakeOutcome ?? "")
    point.doubles.push(e.state?.durationMs ?? 0)
  } else if (e.kind === "notification_pipeline") {
    point.blobs.push(
      "",
      "",
      "",
      "",
      e.state?.notifStage ?? "",
      e.state?.notifOutcome ?? "",
    )
    point.doubles.push(e.state?.durationMs ?? 0)
  } else if (e.kind === "native_boot_failed" || e.kind === "ui_retry" || e.kind === "boot_stall") {
    const reason = e.state?.probeReason ?? e.state?.ipcFailureReason ?? ""
    const stage = e.state?.stallStage ?? ""
    const bootDetail = (stage && reason ? `${stage}:${reason}` : (reason || stage)).slice(0, 64)
    if (bootDetail) {
      point.blobs.push("", "", "", "", "", "", bootDetail)
    }
  } else if (e.kind === "native_exception" || e.kind === "rust_panic") {
    const crashDetail = formatNativeCrashWaeDetail(e)
    if (crashDetail) {
      point.blobs.push("", "", "", "", "", "", crashDetail)
    }
  }
  return point
}

export function resetClientErrorTelemetryForTests(): void {
  collectorState[0].length = 0
  collectorState[1].clear()
  collectorState[2] = 0
  collectorState[3] = 0
  collectorState[4]?.()
  collectorState[4] = null
}
