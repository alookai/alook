import { BUSINESS_SCHEMA_VERSION } from "../business-schema-version"
import { isMobile, isTauri } from "../mode"
import {
  buildClientErrorEvent,
  redactClientErrorText,
  resolveClientErrorPlatform,
  sanitizeClientErrorAssetPath,
  sanitizeClientErrorRoute,
  serializeBoundedClientErrorBatch,
  type ClientErrorKind,
  type ClientErrorState,
  type MobilePushWakeOutcome,
  type MobilePushWakeSource,
  type NotifPipelineOutcome,
  type NotifPipelineStage,
} from "./client-core"
export type {
  MobilePushWakeOutcome,
  MobilePushWakeSource,
  NotifPipelineOutcome,
  NotifPipelineStage,
}
import { collectorState as cs } from "./collector-state"

const ENDPOINT = "/api/client-errors"
const JSON_TYPE = "application/json"
const HOST_RE = /^(?:(?:staging\.)?alook\.ai|localhost|127\.0\.0\.1)$/i

interface CollectorEventLike {
  type?: unknown
  target?: { tagName?: unknown; src?: unknown; href?: unknown } | null
  error?: unknown
  message?: unknown
  filename?: unknown
  lineno?: unknown
  colno?: unknown
  reason?: unknown
}
type CollectorListener = (event: CollectorEventLike) => void
interface CollectorEventTarget {
  addEventListener: (type: string, listener: CollectorListener, capture?: boolean) => void
  removeEventListener: (type: string, listener: CollectorListener, capture?: boolean) => void
}
interface CollectorWindow extends CollectorEventTarget {
  location?: { origin?: string; hostname?: string; pathname?: string }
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
  defaultCode?: string
  componentStack?: string | readonly string[] | null
  noStack?: boolean
  fallbackFrame?: string
  breadcrumbs?: string[]
  state?: ClientErrorState
  force?: boolean
}

const trimStr = (v: unknown) => (typeof v === "string" ? v.trim() : "")

export function recordClientErrorBreadcrumb(entry: string, route?: boolean): void {
  try {
    const clean = route ? `route:${sanitizeClientErrorRoute(entry)}` : redactClientErrorText(entry, 64)
    const crumbs = cs[0]
    if (!clean || crumbs.at(-1) === clean) return
    if (crumbs.length >= 15) crumbs.shift()
    crumbs.push(clean)
  } catch {}
}

export function reportClientError(error: unknown, options?: ReportClientErrorOptions): boolean {
  try {
    const { window: win, navigator: nav, document: doc } = globalThis as CollectorGlobal
    let host = trimStr(win?.location?.hostname)
    while (host.endsWith(".")) host = host.slice(0, -1)
    if (!HOST_RE.test(host) || cs[2] >= 20) return false
    let swState = "unsupported"
    try { swState = nav && "serviceWorker" in nav ? (nav.serviceWorker?.controller?.state ?? "none") : swState }
    catch { swState = "unavailable" }
    const ev = buildClientErrorEvent(error, {
      ...options,
      platform: resolveClientErrorPlatform(isTauri(), isMobile(), nav?.userAgent ?? "", win?.__ALOOK_NATIVE_RUNTIME__?.platform),
      appVersion: process.env.NEXT_PUBLIC_APP_VERSION ?? "",
      webBuildId: process.env.NEXT_PUBLIC_WEB_BUILD_ID || "development",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      pathname: win?.location?.pathname,
      breadcrumbs: options?.breadcrumbs ?? cs[0],
      state: {
        swState,
        online: nav?.onLine,
        visibilityState: doc?.visibilityState,
        ...options?.state,
      },
    })
    if (!ev || (!options?.force && cs[1].has(ev.fingerprint!))) return false
    const body = serializeBoundedClientErrorBatch(ev)
    if (!body) return false
    cs[1].add(ev.fingerprint!)
    cs[2] += 1
    try { if (nav?.sendBeacon?.(ENDPOINT, new Blob([body], { type: JSON_TYPE }))) return true } catch {}
    return typeof fetch === "function" && (void fetch(ENDPOINT, { method: "POST", credentials: "same-origin", keepalive: true, headers: { "Content-Type": JSON_TYPE }, body } as RequestInit).catch(() => {}), true)
  } catch { return false }
}

export function installGlobalClientErrorListeners(): () => void {
  const { window: win, document: doc } = globalThis as CollectorGlobal
  if (!win) return () => {}
  if ((cs[3] += 1) === 1) {
    const onNet: CollectorListener = (ev) => recordClientErrorBreadcrumb(`net:${ev.type}`)
    const onErr: CollectorListener = (ev) => {
      const t = ev.target
      const tag = trimStr(t?.tagName).toUpperCase()
      if (tag === "SCRIPT" || tag === "LINK") {
        const p = sanitizeClientErrorAssetPath((t?.src || t?.href) as string, win.location?.origin)
        if (p) {
          recordClientErrorBreadcrumb("err:chunk")
          reportClientError(`Chunk load (${tag}): ${p}`, { kind: "chunk_load", boundary: "window_error", code: "chunk_resource_error", noStack: true })
        }
        return
      }
      const msg = trimStr(ev.message)
      const fn = redactClientErrorText(ev.filename as string)
      const ln = +(ev.lineno as number) || 0
      const e = ev.error
      if (e != null || msg || fn || ln) {
        reportClientError(e ?? msg, {
          boundary: "window_error",
          code: e == null
            ? (!fn && !ln && /^Script error\.?$/i.test(msg) ? "cross_origin_script_error" : "window_error_no_error_obj")
            : undefined,
          fallbackFrame: fn ? `at ${fn}:${ln}:${+(ev.colno as number) || 0}` : undefined,
        })
      }
    }
    const onRej: CollectorListener = (ev) => reportClientError(ev.reason, { defaultKind: "unhandled_rejection", boundary: "unhandled_rejection" })
    const onVis: CollectorListener = () => recordClientErrorBreadcrumb(`vis:${doc?.visibilityState ?? ""}`)
    const bind = (m: "addEventListener" | "removeEventListener") => {
      win[m]("error", onErr, true)
      win[m]("unhandledrejection", onRej)
      win[m]("online", onNet)
      win[m]("offline", onNet)
      doc?.[m]("visibilitychange", onVis)
    }
    bind("addEventListener")
    cs[4] = () => bind("removeEventListener")
  }
  let on = true
  return () => {
    if (on) {
      on = false
      if (cs[3] > 0 && (cs[3] -= 1) === 0) {
        cs[4]?.()
        cs[4] = null
      }
    }
  }
}
