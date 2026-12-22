import {
  CLIENT_ERROR_MAX_BREADCRUMBS,
  CLIENT_ERROR_MAX_MESSAGE_LENGTH,
  CLIENT_ERROR_NAME_RE,
  computeClientErrorFingerprint,
  redactClientErrorText,
  sanitizeClientErrorBreadcrumb,
  sanitizeClientErrorRoute,
  sanitizeClientErrorSlug,
  sanitizeClientErrorStack,
  type ClientErrorEventInput,
  type ClientErrorKind,
  type ClientErrorPlatform,
  type ClientErrorState,
} from "./client-core"

export {
  buildClientErrorEvent,
  CLIENT_ERROR_MAX_BREADCRUMB_LENGTH,
  CLIENT_ERROR_MAX_BREADCRUMBS,
  CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES,
  CLIENT_ERROR_MAX_FRAME_LENGTH,
  CLIENT_ERROR_MAX_MESSAGE_LENGTH,
  CLIENT_ERROR_MAX_STACK_FRAMES,
  computeClientErrorFingerprint,
  extractSafeErrorFields,
  redactClientErrorText,
  resolveClientErrorPlatform,
  sanitizeClientErrorBreadcrumb,
  sanitizeClientErrorRoute,
  sanitizeClientErrorStack,
  serializeBoundedClientErrorBatch,
  type BuildClientErrorContext,
  type ClientErrorEventInput,
  type ClientErrorKind,
  type ClientErrorPlatform,
  type ClientErrorState,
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

export const CLIENT_ERROR_KINDS = [
  "js_error",
  "unhandled_rejection",
  "react_boundary",
  "chunk_load",
  "sw_update_failed",
  "boot_stall",
  "webview_terminated",
  "rust_panic",
  "native_exception",
] as const satisfies readonly ClientErrorKind[]

export const CLIENT_ERROR_MAX_BATCH_EVENTS = 5
export const CLIENT_ERROR_MAX_REQUEST_BYTES = 8 * 1024
export const CLIENT_ERROR_MAX_INDEX_BYTES = 96

export interface NormalizedClientErrorEvent {
  platform: ClientErrorPlatform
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
  breadcrumbs: string[]
  state?: ClientErrorState
}

export interface ClientErrorWaeDataPoint {
  indexes: [string]
  blobs: [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ]
  doubles: [number, number]
}

function clampInt(v: unknown, max: number): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? Math.min(v, max) : undefined
}

export function normalizeClientErrorEvent(input: ClientErrorEventInput): NormalizedClientErrorEvent {
  const appVersion = typeof input.appVersion === "string" && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,23}$/.test(input.appVersion) ? input.appVersion : ""
  const webBuildId = typeof input.webBuildId === "string" && /^[\w.-]{1,48}$/.test(input.webBuildId) ? input.webBuildId : ""
  const schemaVersion = clampInt(input.schemaVersion, 999_999) ?? 0
  const surface = sanitizeClientErrorRoute(input.surface)
  const boundary = sanitizeClientErrorSlug(input.boundary)
  const name = typeof input.name === "string" && CLIENT_ERROR_NAME_RE.test(input.name) ? input.name : "Error"
  const code = sanitizeClientErrorSlug(input.code)
  const message = redactClientErrorText(input.message, CLIENT_ERROR_MAX_MESSAGE_LENGTH)
  const stack = sanitizeClientErrorStack(input.stack)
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
  }
  const hasState = Object.keys(state).length > 0
  const fingerprint = typeof input.fingerprint === "string" && /^[a-z0-9_-]{4,48}$/.test(input.fingerprint)
    ? input.fingerprint
    : computeClientErrorFingerprint({ kind: input.kind, boundary, name, code, surface, frame: stack[0], message })

  return {
    platform: input.platform,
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
    breadcrumbs,
    ...(hasState ? { state } : {}),
  }
}

export function toClientErrorWaeDataPoint(e: NormalizedClientErrorEvent): ClientErrorWaeDataPoint {
  return {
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
    ],
    doubles: [1, e.state?.recoveryAttempt ?? 0],
  }
}
