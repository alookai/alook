export type ClientErrorPlatform =
  | "web"
  | "desktop_macos"
  | "desktop_windows"
  | "desktop_linux"
  | "ios"
  | "android"

export type ClientErrorKind =
  | "js_error"
  | "unhandled_rejection"
  | "react_boundary"
  | "chunk_load"
  | "sw_update_failed"
  | "boot_stall"
  | "webview_terminated"
  | "rust_panic"
  | "native_exception"

export const CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES = 4 * 1024
export const CLIENT_ERROR_MAX_STACK_FRAMES = 8
export const CLIENT_ERROR_MAX_BREADCRUMBS = 15
export const CLIENT_ERROR_MAX_MESSAGE_LENGTH = 256
export const CLIENT_ERROR_MAX_FRAME_LENGTH = 160
export const CLIENT_ERROR_MAX_BREADCRUMB_LENGTH = 64

export interface ClientErrorState {
  swState?: string
  online?: boolean
  visibilityState?: string
  recoveryAttempt?: number
  expectedSchemaVersion?: number
  availableBuildId?: string
  elapsedMs?: number
  stallStage?: string
}

export interface ClientErrorEventInput {
  platform: ClientErrorPlatform
  kind: ClientErrorKind
  appVersion?: string
  webBuildId?: string
  schemaVersion?: number
  surface?: string
  boundary?: string
  fingerprint?: string
  name?: string
  code?: string
  message?: string
  stack?: string[]
  breadcrumbs?: string[]
  state?: ClientErrorState
}

export interface SafeExtractedErrorFields {
  name: string
  message: string
  stack: string
  code: string
}

export interface BuildClientErrorContext {
  platform: ClientErrorPlatform
  kind?: ClientErrorKind
  defaultKind?: ClientErrorKind
  appVersion?: string
  webBuildId?: string
  schemaVersion?: number
  pathname?: string | null
  boundary?: string
  code?: string
  breadcrumbs?: string[]
  state?: ClientErrorState
}

const C_SUB_RE = /^(?:me|invite|preview|channel|dm|work|server)$/
const TOP_STATIC_RE = /^(?:pricing|download|privacy|security|contact|tools|auth)$/
const TOP_SLUG_RE = /^(?:blog|tutorials|usecases)$/
const PATH_TOK_RE = /(\/(?:c\/(?:invite|preview|channels?|dms?|work|servers?)|p))\/[^\s)"'<>]+/gi
const SENSITIVE_RE = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}\b|\bBearer\s+[\w.~+/=-]{6,}|\b(?:alook|cmk|cmt|crk|sk|anon)_[\w-]{4,}|\b(?:(?:access|refresh|id)_)?token=[^\s&"'<>)]+|\btarget=[^\s&"'<>)]+|\b[\w.%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,6}[A-Za-z]{2,24}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:\/(?:Users|home)\/|[A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s):"'<>]+|\/(?:var\/mobile\/Containers|data\/user\/\d+)\/[^\s):"'<>]+/gi
const ORIGIN_RE = /(?:https?|file|webpack-internal|capacitor|tauri):\/\/[^/\s):"'<>]+/gi
const CHUNK_RE = /ChunkLoadError|Loading chunk|dynamically imported|module script|CSS chunk/i
export const CLIENT_ERROR_NAME_RE = /^[\w.-]{1,48}$/
const SLUG_RE = /^[a-z0-9][a-z0-9_.:/-]{0,47}$/

export function resolveClientErrorPlatform(
  tauri: boolean,
  mobile: boolean,
  ua: string,
  nativePlatform?: unknown,
): ClientErrorPlatform {
  if (!tauri) return "web"
  if (nativePlatform === "ios" || nativePlatform === "android") return nativePlatform
  if (nativePlatform === "macos" || nativePlatform === "windows" || nativePlatform === "linux") {
    return `desktop_${nativePlatform}`
  }
  return mobile
    ? (/android/i.test(ua) ? "android" : "ios")
    : /win/i.test(ua) ? "desktop_windows" : /linux/i.test(ua) ? "desktop_linux" : "desktop_macos"
}

export function sanitizeClientErrorRoute(raw: string | undefined | null): string {
  if (!raw || typeof raw !== "string") return "/other"
  let p = raw.trim()
  if (/^[a-z][\w+.-]{0,24}:\/\//i.test(p)) try { p = new URL(p).pathname } catch { return "/other" }
  const [a, b] = p.split(/[?#]/, 1)[0]!.split("/").filter(Boolean)
  if (!a) return "/"
  if (a === "c") {
    const sub = b?.replace(/-shell$|s$/, "")
    return !b ? "/c" : sub && C_SUB_RE.test(sub) ? `/c/${sub}` : "/c/other"
  }
  if (a === "p") return "/p/:token"
  if (a === "sign-in" || a === "login") return "/sign-in"
  if (TOP_STATIC_RE.test(a)) return `/${a}`
  if (TOP_SLUG_RE.test(a)) return b ? `/${a}/:slug` : `/${a}`
  return "/other"
}

export function redactClientErrorText(raw: string | undefined | null, maxLen = CLIENT_ERROR_MAX_MESSAGE_LENGTH): string {
  if (!raw || typeof raw !== "string") return ""
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[?#][^\s)"'<>]+/g, "")
    .replace(PATH_TOK_RE, "$1/[r]")
    .replace(SENSITIVE_RE, "[r]")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, maxLen)
}

export function sanitizeClientErrorStack(rawStack: string | readonly string[] | undefined | null): string[] {
  if (!rawStack) return []
  const lines = typeof rawStack === "string" ? rawStack.split(/\r?\n/) : rawStack
  const out: string[] = []
  for (let i = 0; i < lines.length && out.length < CLIENT_ERROR_MAX_STACK_FRAMES; i += 1) {
    const t = typeof lines[i] === "string" ? lines[i]!.trim() : ""
    if (!t || (i === 0 && typeof rawStack === "string" && lines.length > 1 && !/^(?:at\s|@|\S+@)/.test(t))) continue
    const clean = redactClientErrorText(t.replace(ORIGIN_RE, ""), CLIENT_ERROR_MAX_FRAME_LENGTH)
    if (clean) out.push(clean)
  }
  return out
}

export function sanitizeClientErrorBreadcrumb(raw: string | undefined | null): string {
  return redactClientErrorText(raw, CLIENT_ERROR_MAX_BREADCRUMB_LENGTH)
}

export function sanitizeClientErrorSlug(raw: string | undefined): string {
  if (!raw || typeof raw !== "string") return ""
  const normalized = raw.trim().toLowerCase().replace(/[^a-z0-9_.:/-]+/g, "_")
  let start = 0
  let end = normalized.length
  while (start < end && normalized.charCodeAt(start) === 95) start += 1
  while (end > start && normalized.charCodeAt(end - 1) === 95) end -= 1
  const clean = normalized.slice(start, Math.min(end, start + 48))
  return SLUG_RE.test(clean) ? clean : ""
}

function readStr(obj: object, key: string): string {
  try {
    const v = (obj as Record<string, unknown>)[key]
    return typeof v === "string" ? v : ""
  } catch { return "" }
}

export function extractSafeErrorFields(error: unknown): SafeExtractedErrorFields {
  if (typeof error === "string") return { name: "Error", message: redactClientErrorText(error), stack: "", code: "" }
  if (!error || typeof error !== "object") return { name: "Error", message: "", stack: "", code: "" }
  const n = readStr(error, "name")
  return {
    name: CLIENT_ERROR_NAME_RE.test(n) ? n : "Error",
    message: redactClientErrorText(readStr(error, "message")),
    stack: readStr(error, "stack"),
    code: sanitizeClientErrorSlug(readStr(error, "code") || readStr(error, "digest")),
  }
}

export function computeClientErrorFingerprint(parts: {
  kind: string
  boundary?: string
  name?: string
  code?: string
  surface?: string
  frame?: string
  message?: string
}): string {
  const s = `${parts.kind}|${parts.boundary ?? ""}|${parts.name ?? ""}|${parts.code ?? ""}|${parts.surface ?? ""}|${parts.frame || (parts.message ?? "").slice(0, 80)}`
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return `fp_${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`
}

export function buildClientErrorEvent(error: unknown, ctx: BuildClientErrorContext): ClientErrorEventInput | null {
  const ex = extractSafeErrorFields(error)
  if (/ResizeObserver loop/i.test(ex.message)) return null
  const stack = sanitizeClientErrorStack(ex.stack)
  const surface = sanitizeClientErrorRoute(ctx.pathname)
  const boundary = ctx.boundary ?? ""
  const code = ctx.code ?? ex.code
  const kind: ClientErrorKind = ctx.kind ?? (CHUNK_RE.test(ex.name) || CHUNK_RE.test(ex.message) ? "chunk_load" : (ctx.defaultKind ?? "js_error"))
  const fingerprint = computeClientErrorFingerprint({ kind, boundary, name: ex.name, code, surface, frame: stack[0], message: ex.message })
  return {
    platform: ctx.platform,
    kind,
    appVersion: ctx.appVersion ?? "",
    webBuildId: ctx.webBuildId ?? "",
    schemaVersion: ctx.schemaVersion ?? 0,
    surface,
    boundary,
    fingerprint,
    name: ex.name,
    code,
    message: ex.message,
    stack,
    breadcrumbs: (ctx.breadcrumbs ?? []).slice(-CLIENT_ERROR_MAX_BREADCRUMBS),
    ...(ctx.state ? { state: ctx.state } : {}),
  }
}

export function serializeBoundedClientErrorBatch(event: ClientErrorEventInput): string | null {
  const copy: ClientErrorEventInput = { ...event }
  const sizeOf = (s: string) => (typeof Blob !== "undefined" ? new Blob([s]).size : s.length * 2)
  let body = JSON.stringify({ events: [copy] })
  if (sizeOf(body) > CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES) {
    copy.breadcrumbs = []
    body = JSON.stringify({ events: [copy] })
  }
  if (sizeOf(body) > CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES) {
    copy.stack = copy.stack?.slice(0, 2)
    copy.message = copy.message?.slice(0, 96)
    body = JSON.stringify({ events: [copy] })
  }
  return sizeOf(body) <= CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES ? body : null
}
