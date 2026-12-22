import { BUSINESS_SCHEMA_VERSION } from "../business-schema-version"
import { isMobile, isTauri } from "../mode"
import {
  buildClientErrorEvent,
  redactClientErrorText,
  resolveClientErrorPlatform,
  sanitizeClientErrorRoute,
  serializeBoundedClientErrorBatch,
  type ClientErrorKind,
  type ClientErrorState,
} from "./client-core"

export { sanitizeClientErrorRoute }

const ENDPOINT = "/api/client-errors"
const JSON_TYPE = "application/json"
const HOST_RE = /^(?:(?:staging\.)?alook\.ai|localhost|127\.0\.0\.1)$/i

interface CollectorEventLike {
  target?: { tagName?: unknown; src?: unknown; href?: unknown } | null
  error?: unknown
  message?: unknown
  reason?: unknown
}
type CollectorListener = (event: CollectorEventLike) => void
interface CollectorEventTarget {
  addEventListener: (type: string, listener: CollectorListener, capture?: boolean) => void
  removeEventListener: (type: string, listener: CollectorListener, capture?: boolean) => void
}
interface CollectorWindow extends CollectorEventTarget {
  location?: { hostname?: string; pathname?: string }
  __ALOOK_NATIVE_RUNTIME__?: { platform?: unknown }
}
interface CollectorNavigator {
  userAgent?: string
  onLine?: boolean
  serviceWorker?: { controller?: { state?: string } | null }
  sendBeacon?: (url: string, data?: BodyInit | null) => boolean
}
interface CollectorDocument extends CollectorEventTarget {
  visibilityState?: string
}
interface CollectorGlobal {
  window?: CollectorWindow
  navigator?: CollectorNavigator
  document?: CollectorDocument
}

export interface ReportClientErrorOptions {
  kind?: ClientErrorKind
  defaultKind?: ClientErrorKind
  boundary?: string
  code?: string
  state?: ClientErrorState
  force?: boolean
}

const crumbs: string[] = []
const seen = new Set<string>()
let sent = 0
let refs = 0
let unbind: (() => void) | null = null
let webBuildId = ""

export function configureClientErrorBuildId(id: string): void {
  if (id) webBuildId = id
}

const send = (nav: CollectorNavigator | undefined, body: string): boolean => {
  try {
    if (nav?.sendBeacon?.(ENDPOINT, new Blob([body], { type: JSON_TYPE }))) return true
  } catch {}
  try {
    if (typeof fetch !== "function") return false
    void fetch(ENDPOINT, { method: "POST", credentials: "same-origin", keepalive: true, headers: { "Content-Type": JSON_TYPE }, body } as RequestInit).catch(() => {})
    return true
  } catch { return false }
}

export function recordClientErrorBreadcrumb(entry: string): void {
  try {
    const clean = redactClientErrorText(entry, 64)
    if (!clean || crumbs[crumbs.length - 1] === clean) return
    if (crumbs.length >= 15) crumbs.shift()
    crumbs.push(clean)
  } catch {}
}

export function reportClientError(error: unknown, options?: ReportClientErrorOptions): boolean {
  try {
    const { window: win, navigator: nav, document: doc } = globalThis as CollectorGlobal
    let host = win?.location?.hostname ?? ""
    while (host.endsWith(".")) host = host.slice(0, -1)
    if (!host || !HOST_RE.test(host) || sent >= 20) return false
    let swState = "unsupported"
    if (nav) {
      try { if ("serviceWorker" in nav) swState = nav.serviceWorker?.controller?.state ?? "none" }
      catch { swState = "unavailable" }
    }
    const ev = buildClientErrorEvent(error, {
      platform: resolveClientErrorPlatform(isTauri(), isMobile(), nav?.userAgent ?? "", win?.__ALOOK_NATIVE_RUNTIME__?.platform),
      kind: options?.kind,
      defaultKind: options?.defaultKind,
      appVersion: process.env.NEXT_PUBLIC_APP_VERSION ?? "",
      webBuildId: webBuildId || process.env.NEXT_PUBLIC_WEB_BUILD_ID || "development",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      pathname: win?.location?.pathname,
      boundary: options?.boundary,
      code: options?.code,
      breadcrumbs: crumbs,
      state: {
        ...(typeof nav?.onLine === "boolean" ? { online: nav.onLine } : {}),
        swState,
        ...(doc?.visibilityState ? { visibilityState: doc.visibilityState } : {}),
        ...options?.state,
      },
    })
    if (!ev || (!options?.force && ev.fingerprint && seen.has(ev.fingerprint))) return false
    const body = serializeBoundedClientErrorBatch(ev)
    if (!body) return false
    if (ev.fingerprint) seen.add(ev.fingerprint)
    sent += 1
    return send(nav, body)
  } catch { return false }
}

export function installGlobalClientErrorListeners(): () => void {
  const { window: win, document: doc } = globalThis as CollectorGlobal
  if (!win) return () => {}
  if ((refs += 1) === 1 && !unbind) {
    const add: Array<[CollectorEventTarget | undefined, string, CollectorListener, boolean?]> = [
      [win, "error", (ev) => {
        const t = ev.target
        const tag = typeof t?.tagName === "string" ? t.tagName.toUpperCase() : ""
        if (tag === "SCRIPT" || tag === "LINK") {
          const u = String(t?.src || t?.href || "")
          if (!u || u.includes("/_next/static/")) {
            recordClientErrorBreadcrumb("err:chunk")
            reportClientError(new Error(`Chunk load (${tag})`), { kind: "chunk_load", boundary: "window_error", code: "chunk_resource_error" })
          }
          return
        }
        if (ev.error || ev.message) reportClientError(ev.error ?? ev.message, { boundary: "window_error" })
      }, true],
      [win, "unhandledrejection", (ev) => {
        reportClientError(ev.reason ?? "Unhandled rejection", { defaultKind: "unhandled_rejection", boundary: "unhandled_rejection" })
      }],
      [win, "online", () => recordClientErrorBreadcrumb("net:online")],
      [win, "offline", () => recordClientErrorBreadcrumb("net:offline")],
      [doc, "visibilitychange", () => recordClientErrorBreadcrumb(`vis:${doc?.visibilityState ?? ""}`)],
    ]
    const toggle = (on: boolean) => {
      for (const [el, ty, fn, cap] of add) el?.[on ? "addEventListener" : "removeEventListener"](ty, fn, cap)
    }
    toggle(true)
    unbind = () => {
      toggle(false)
      unbind = null
    }
  }
  let on = true
  return () => {
    if (on) {
      on = false
      if ((refs = Math.max(0, refs - 1)) === 0) unbind?.()
    }
  }
}

export function resetClientErrorTelemetryForTests(): void {
  crumbs.length = 0
  seen.clear()
  sent = 0
  refs = 0
  unbind?.()
}
