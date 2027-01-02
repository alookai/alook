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
  | "ui_load_failed"
  | "ui_retry"
  | "agent_runtime_error"
  | "sync_online_reconciled"
  | "boot_timing"
  | "webview_terminated"
  | "rust_panic"
  | "native_exception"
  | "native_boot_failed"
  | "updater_failed"
  | "daemon_lifecycle_event"
  | "daemon_update_outcome"
  | "external_bridge_reused"
  | "api_request_failed"
  | "mobile_push_wake"
  | "notification_pipeline"

export const CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES = 4 * 1024
export const CLIENT_ERROR_MAX_STACK_FRAMES = 8
export const CLIENT_ERROR_MAX_COMPONENT_STACK_FRAMES = 6
export const CLIENT_ERROR_MAX_COMPONENT_FRAME_LENGTH = 96
export const CLIENT_ERROR_MAX_BREADCRUMBS = 15
export const CLIENT_ERROR_MAX_MESSAGE_LENGTH = 256
export const CLIENT_ERROR_MAX_FRAME_LENGTH = 160
export const CLIENT_ERROR_MAX_BREADCRUMB_LENGTH = 64
export const CLIENT_ERROR_MAX_ASSET_PATH_LENGTH = 128
export const CLIENT_ERROR_MAX_ENDPOINT_LENGTH = 96
export const CLIENT_ERROR_MAX_CAUSE_LENGTH = 160

export type BootIpcFailureReason =
  | "ipc_acl_denied"
  | "ipc_command_not_found"
  | "ipc_timeout"
  | "ipc_unknown"

export type MobilePushWakeSource =
  | "channel"
  | "resume"
  | "visibility"
  | "mount"
  | "online"

export type MobilePushWakeOutcome =
  | "navigated"
  | "viewer_mismatch"
  | "aborted"
  | "peek_failed"
  | "navigate_failed"
  | "ack_failed"

export type NotifPipelineStage =
  | "permission"
  | "register"
  | "present"
  | "tap"
  | "dismiss"
  | "badge"
  | "direct_reply"

export type NotifPipelineOutcome =
  | "ok"
  | "suppressed"
  | "denied"
  | "error"
  | "timeout"
  | "stale"

export interface ClientErrorState {
  swState?: string
  online?: boolean
  visibilityState?: string
  recoveryAttempt?: number
  expectedSchemaVersion?: number
  availableBuildId?: string
  elapsedMs?: number
  stallStage?: string
  assetPath?: string
  digest?: string
  cause?: string
  httpStatus?: number
  endpoint?: string
  isJson?: boolean
  probeReason?: string
  bootKind?: "first_pair" | "restart"
  pathRefreshMs?: number
  pathSource?: "cache" | "reg" | "powershell" | "skipped"
  discoveryTotalMs?: number
  healthyCount?: number
  slowestProbeId?: string
  slowestProbeMs?: number
  bootTotalMs?: number
  updateOutcome?: "updated" | "failed" | "rolled_back" | "timed_out"
  installSource?: "external" | "managed"
  fromVersion?: string
  toVersion?: string
  durationMs?: number
  shellVersion?: string
  ipcFailureReason?: BootIpcFailureReason
  wakeSource?: MobilePushWakeSource
  wakeOutcome?: MobilePushWakeOutcome
  notifStage?: NotifPipelineStage
  notifOutcome?: NotifPipelineOutcome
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
  componentStack?: string[]
  breadcrumbs?: string[]
  state?: ClientErrorState
}

export interface SafeExtractedErrorFields {
  name: string
  message: string
  stack: string
  code: string
  digest: string
  cause: string
  httpStatus?: number
  endpoint: string
  assetPath: string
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
  defaultCode?: string
  componentStack?: string | readonly string[] | null
  noStack?: boolean
  fallbackFrame?: string
  breadcrumbs?: string[]
  state?: ClientErrorState
}

const C_SUB_RE = /^(?:me|invite|preview|channel|dm|work|server)$/
const TOP_STATIC_RE = /^(?:pricing|download|privacy|security|contact|tools|auth)$/
const TOP_SLUG_RE = /^(?:blog|tutorials|usecases)$/
const PATH_TOK_RE = /(\/(?:c\/(?:invite|preview|channels?|dms?|work|servers?)|p))\/[^\s)"'<>]+/gi
const SENSITIVE_RE = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}\b|\bbearer\s+[\w.~+/=-]{6,}|\b(?:alook|cmk|cmt|crk|sk|anon)_[\w-]{4,}|\b(?:(?:(?:access|refresh|id)_)?token|target)=[^\s&"'<>)]+|\b[\w.%+-]{1,64}@(?:[a-z0-9-]{1,63}\.){1,6}[a-z]{2,24}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:\/(?:users|home)\/|[a-z]:[\\/]+users[\\/]+)[^\\/\s):"'<>]+|\/(?:var\/mobile\/containers|data\/user\/\d+)\/[^\s):"'<>]+/gi
const ORIGIN_RE = /(?:https?|file|webpack-internal|capacitor|tauri):\/\/[^/\s):"'<>]+/gi
const CHUNK_RE = /ChunkLoadError|Loading chunk|dynamically imported|module script|CSS chunk/i
export const CLIENT_ERROR_NAME_RE = /^[\w.-]{1,48}$/
const DIGEST_RE = /^[\w-]{1,64}$/
const ASSET_PATH_RE = /(?:\/blog-static)?\/_next\/static\/[\w./-]{1,120}/
const COLL_SEG_RE = /(?:invite|channel|dm|server|bot|machine|webhook|message|thread|user)s$/

export function resolveClientErrorPlatform(
  tauri: boolean,
  mobile: boolean,
  ua: string,
  np?: unknown,
): ClientErrorPlatform {
  if (!tauri) return "web"
  const s = typeof np === "string" && /^(?:ios|android|macos|windows|linux)$/.test(np)
    ? np
    : mobile
      ? (/android/i.test(ua) ? "android" : "ios")
      : /win/i.test(ua) ? "windows" : /linux/i.test(ua) ? "linux" : "macos"
  return (/^[ia]/.test(s) ? s : `desktop_${s}`) as ClientErrorPlatform
}

function toPathname(raw: unknown, origin?: string): string {
  const s = typeof raw === "string" ? raw.trim().slice(0, 512) : ""
  if (!s) return ""
  try {
    const u = new URL(s, origin || "https://a")
    return origin && u.origin !== origin ? "" : u.pathname
  } catch { return "" }
}

export function sanitizeClientErrorRoute(raw: string | undefined | null): string {
  const p = toPathname(raw)
  const [a, b] = p.split("/").filter(Boolean)
  if (!a) return p ? "/" : "/other"
  if (a === "c") {
    const sub = b?.replace(/-shell$|s$/, "")
    return !b ? "/c" : C_SUB_RE.test(sub!) ? `/c/${sub}` : "/c/other"
  }
  if (a === "p") return "/p/:token"
  if (a === "sign-in" || a === "login") return "/sign-in"
  if (TOP_STATIC_RE.test(a)) return `/${a}`
  return TOP_SLUG_RE.test(a) ? `/${a}${b ? "/:slug" : ""}` : "/other"
}

export function sanitizeClientErrorAssetPath(raw: string | undefined | null, origin?: string): string {
  if (typeof raw !== "string") return ""
  const src = origin ? toPathname(raw, origin) : raw.slice(0, 512)
  const m = ASSET_PATH_RE.exec(src)?.[0] ?? ""
  return m.length <= 128 && !m.includes("..") && (!origin || m === src) ? m : ""
}

export function sanitizeClientErrorEndpoint(raw: string | undefined | null): string {
  const p = toPathname(raw)
  if (!p.startsWith("/api/")) return ""
  const s = p.split("/").filter(Boolean).slice(0, 8)
  return s[1]
    ? `/${s.map((v, i) => (v === ":id" || v === "me" || (/^[a-z][a-z-]{1,22}$/.test(v) && !COLL_SEG_RE.test(s[i - 1] ?? "")) ? v : ":id")).join("/")}`.slice(0, 96)
    : ""
}

export function redactClientErrorText(raw: string | undefined | null, maxLen = CLIENT_ERROR_MAX_MESSAGE_LENGTH): string {
  return typeof raw === "string"
    ? raw.replace(/[?#][^\s)"'<>]+/g, "").replace(PATH_TOK_RE, "$1/[r]").replace(SENSITIVE_RE, "[r]").replace(/\s+/g, " ").trim().slice(0, maxLen)
    : ""
}

function sanitizeLines(raw: string | readonly string[] | undefined | null, max: number, maxLen: number, skipHeader = false): string[] {
  if (!raw) return []
  const isStr = typeof raw === "string"
  const lines = isStr ? raw.split("\n") : raw
  const skip = skipHeader && isStr && lines.length > 1 && !/^(?:at\s|@|\S+@)/.test(lines[0]!.trim()) ? 1 : 0
  return lines
    .slice(skip)
    .map((l) => (typeof l === "string" ? redactClientErrorText(l.replace(ORIGIN_RE, ""), maxLen) : ""))
    .filter(Boolean)
    .slice(0, max)
}

export const sanitizeClientErrorStack = (rawStack: string | readonly string[] | undefined | null): string[] =>
  sanitizeLines(rawStack, 8, 160, true)

export const sanitizeClientErrorComponentStack = (raw: string | readonly string[] | undefined | null): string[] =>
  sanitizeLines(raw, 6, 96)

export const sanitizeClientErrorBreadcrumb = (raw: string | undefined | null): string =>
  redactClientErrorText(raw, 64)

export const sanitizeClientErrorDigest = (raw: string | undefined | null): string =>
  typeof raw === "string" && DIGEST_RE.test(raw) ? raw : ""

export function sanitizeClientErrorSlug(raw: string | undefined): string {
  if (typeof raw !== "string") return ""
  let c = raw.toLowerCase().replace(/[^a-z0-9_.:/-]+/g, "_").replace(/^_+/, "")
  while (c.endsWith("_")) c = c.slice(0, -1)
  c = c.slice(0, 48)
  return /^[a-z0-9]/.test(c) ? c : ""
}

const get = (o: unknown, k: string): unknown => {
  try {
    return o != null ? (o as Record<string, unknown>)[k] : undefined
  } catch {
    return undefined
  }
}
const str = (o: unknown, k: string): string => {
  const v = get(o, k)
  return typeof v === "string" ? v : ""
}
const ctor = (o: unknown): string => {
  const n = str(get(o, "constructor"), "name")
  return n !== "Object" && CLIENT_ERROR_NAME_RE.test(n) ? n : ""
}

export function extractSafeErrorFields(error: unknown): SafeExtractedErrorFields {
  const res: SafeExtractedErrorFields = { name: "Error", message: "", stack: "", code: "", digest: "", cause: "", endpoint: "", assetPath: "" }
  let prev: unknown = null
  let cur: unknown = error
  for (let d = 0; d < 3 && cur != null && (!d || (cur !== error && cur !== prev)); d += 1) {
    let part = ""
    if (typeof cur !== "object") {
      const m = redactClientErrorText(cur as string, d ? 80 : 256)
      if (!d) {
        res.message = m
        res.assetPath = sanitizeClientErrorAssetPath(cur as string)
      } else part = m
      break
    }
    let name = str(cur, "name")
    let msg = str(cur, "message")
    const tgt = get(cur, "target")
    const ep = msg ? 0 : get(cur, "error") ?? get(tgt, "error") ?? get(cur, "reason")
    const src = ep && typeof ep === "object" ? ep : cur
    const rs = get(cur, "status") ?? get(src, "status")
    const st = Number.isInteger(rs) && (rs as number) >= 0 && (rs as number) <= 599 ? (rs as number) : undefined
    if (!msg) {
      msg = typeof ep === "string" ? ep : str(src, "message")
      if (!msg) {
        const ty = str(cur, "type")
        if (st != null) { msg = `HTTP ${st} ${str(src, "statusText")}`.trim(); name ||= "HttpResponse" }
        else if (CLIENT_ERROR_NAME_RE.test(ty)) {
          const tn = ctor(tgt)
          msg = `Event(${ty}${tn ? `:${tn}` : ""})`
          name ||= ctor(cur) || "Event"
        }
      }
    }
    name ||= str(src, "name") || ctor(cur)
    if (!CLIENT_ERROR_NAME_RE.test(name)) name = "Error"
    const cm = redactClientErrorText(msg)
    const rc = get(cur, "code") ?? get(src, "code")
    const cc = sanitizeClientErrorSlug(Number.isInteger(rc) && (rc as number) > 0 ? `${rc}` : rc as string)
    if (!d) {
      const dg = str(cur, "digest")
      res.name = name
      res.message = cm
      res.stack = str(cur, "stack") || str(src, "stack")
      res.digest = DIGEST_RE.test(dg) ? dg : ""
    } else {
      const tag = st != null ? (cc ? `${st},${cc}` : `${st}`) : cc
      part = `${tag ? `${name}(${tag})` : name}${cm ? `: ${cm}` : ""}`
    }
    res.httpStatus ??= st
    res.code ||= cc
    res.endpoint ||= sanitizeClientErrorEndpoint(str(cur, "endpoint") || str(cur, "url"))
    res.assetPath ||= sanitizeClientErrorAssetPath(str(cur, "request") || msg)
    prev = cur
    cur = get(cur, "cause")
    if (part) res.cause = (res.cause ? `${res.cause} <- ${part}` : part).slice(0, 160)
  }
  if (!res.message && !res.code && res.httpStatus == null && !res.stack) {
    const t = error === null ? "null" : typeof error
    res.message = `${res.name}(${t})`
    res.code = `empty_rejection_${t}`
  }
  return res
}

function hashFingerprint(s: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0")
  return `fp_${hex(h1)}${hex(h2)}`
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
  return hashFingerprint(`${parts.kind}|${parts.boundary ?? ""}|${parts.name ?? ""}|${parts.code ?? ""}|${parts.surface ?? ""}|${parts.frame || (parts.message ?? "").slice(0, 80)}`)
}

export function buildClientErrorEvent(error: unknown, ctx: BuildClientErrorContext): ClientErrorEventInput | null {
  const ex = extractSafeErrorFields(error)
  if (/ResizeObserver loop/i.test(ex.message) || (ctx.defaultKind === "unhandled_rejection" && ex.name === "AbortError")) {
    return null
  }
  const s0 = ctx.noStack ? [] : sanitizeLines(ex.stack, 8, 160, true)
  const stack = ctx.noStack || s0.length ? s0 : sanitizeLines(ctx.fallbackFrame, 1, 160)
  const componentStack = sanitizeLines(ctx.componentStack, 6, 96)
  const surface = sanitizeClientErrorRoute(ctx.pathname)
  const boundary = ctx.boundary ?? ""
  const code = ctx.code ?? (ex.code || (ex.httpStatus != null ? `http_${ex.httpStatus}` : "") || ctx.defaultCode || "")
  const kind: ClientErrorKind = ctx.kind ?? (CHUNK_RE.test(`${ex.name} ${ex.message}`) ? "chunk_load" : (ctx.defaultKind ?? "js_error"))
  const state: ClientErrorState = { ...ctx.state }
  ex.assetPath = sanitizeClientErrorAssetPath(state.assetPath) || ex.assetPath
  delete state.assetPath
  for (const k of ["digest", "cause", "httpStatus", "endpoint", "assetPath"] as const) {
    if (state[k] == null && (ex[k] || ex[k] === 0)) (state as Record<string, unknown>)[k] = ex[k]
  }
  const out: ClientErrorEventInput = {
    platform: ctx.platform,
    kind,
    appVersion: ctx.appVersion ?? "",
    webBuildId: ctx.webBuildId ?? "",
    schemaVersion: ctx.schemaVersion ?? 0,
    surface,
    boundary,
    fingerprint: hashFingerprint(`${kind}|${boundary}|${ex.name}|${code}|${surface}|${kind === "chunk_load" ? "" : (stack[0] || ex.message.slice(0, 80))}`),
    name: ex.name,
    code,
    message: ex.message,
    stack,
    breadcrumbs: (ctx.breadcrumbs ?? []).slice(-15),
  }
  if (componentStack.length) out.componentStack = componentStack
  if (Object.keys(state).length) out.state = state
  return out
}

export function serializeBoundedClientErrorBatch(event: ClientErrorEventInput): string | null {
  const c: ClientErrorEventInput = { ...event }
  for (const step of [
    () => {},
    () => { c.breadcrumbs = [] },
    () => { delete c.componentStack },
    () => {
      c.stack = c.stack?.slice(0, 2)
      c.message = c.message?.slice(0, 96)
      if (c.state?.cause) c.state = { ...c.state, cause: c.state.cause.slice(0, 80) }
    },
  ]) {
    step()
    const b = JSON.stringify({ events: [c] })
    if (new Blob([b]).size <= 4096) return b
  }
  return null
}
