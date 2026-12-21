"use client"

import {
  ANALYTICS_ANON_PREFIX, ANALYTICS_MAX_BATCH_EVENTS, isPrivacyOptOutExempt, isValidAnonymousActorId,
  parseAnalyticsEvent, type AnalyticsEventInput, type AnalyticsPlatform, type NormalizedAnalyticsEvent,
} from "@alook/shared/analytics"
import { isMobile, isTauri } from "@alook/shared/mode"
import { readAnalyticsConsent } from "@/lib/analytics-consent"

const ENDPOINT = "/api/analytics/events"
const ANON_KEY = "alook:analytics-anon-id"
const MAX_BUFFER_EVENTS = 64
const FLUSH_INTERVAL_MS = 5_000
const NATIVE_PLATFORMS = new Set<string>(["macos", "windows", "linux", "ios", "android"])
const UA_PLATFORMS: ReadonlyArray<[RegExp, AnalyticsPlatform]> = [
  [/(iphone|ipad|ipod)/i, "ios"], [/android/i, "android"], [/(macintosh|macintel|mac os)/i, "macos"],
  [/win/i, "windows"], [/linux/i, "linux"],
]

export type MeasureAnalyticsOperationMeta = {
  surface?: string; target?: string; value?: number; entrySource?: string
  errorCode?: (error: unknown) => string | undefined
}

const buffer: NormalizedAnalyticsEvent[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let cachedAnonId: string | null = null
let lifecycleBound = false

const nowMs = () =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()

function detectPlatform(): AnalyticsPlatform {
  const nativePlatform = typeof window !== "undefined"
    ? (window as Window & { __ALOOK_NATIVE_RUNTIME__?: { platform?: unknown } }).__ALOOK_NATIVE_RUNTIME__?.platform
    : undefined
  if (typeof nativePlatform === "string" && NATIVE_PLATFORMS.has(nativePlatform)) return nativePlatform as AnalyticsPlatform
  const ua = typeof navigator !== "undefined" ? `${navigator.userAgent ?? ""} ${navigator.platform ?? ""}` : ""
  return UA_PLATFORMS.find(([re]) => re.test(ua))?.[1] ?? "web"
}
function detectEntrySource(): string {
  if (isTauri()) return isMobile() ? "mobile" : "desktop"
  const pathname = typeof window !== "undefined" ? window.location?.pathname ?? "" : ""
  if (pathname === "/") return "web_landing"
  if (pathname === "/c/invite" || pathname.startsWith("/c/invite/")) return "invite"
  return pathname ? "web_direct" : ""
}
function getAnonActorId(): string {
  if (cachedAnonId) return cachedAnonId
  const makeId = () =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `${ANALYTICS_ANON_PREFIX}${crypto.randomUUID().replaceAll("-", "")}`
      : `${ANALYTICS_ANON_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
  try {
    const storage = typeof window !== "undefined" ? window.sessionStorage : null
    const stored = storage?.getItem(ANON_KEY)
    cachedAnonId = stored && isValidAnonymousActorId(stored) ? stored : makeId()
    if (stored !== cachedAnonId) storage?.setItem(ANON_KEY, cachedAnonId)
  } catch {
    cachedAnonId = makeId()
  }
  return cachedAnonId
}
function clearFlushTimer(): void {
  if (flushTimer === null) return
  clearTimeout(flushTimer)
  flushTimer = null
}
function handleVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") flushAnalyticsEvents()
}

function ensureLifecycleAndSchedule(): void {
  if (!lifecycleBound && typeof window !== "undefined" && typeof document !== "undefined") {
    lifecycleBound = true
    try {
      document.addEventListener("visibilitychange", handleVisibilityChange)
      window.addEventListener("pagehide", flushAnalyticsEvents)
    } catch {}
  }
  if (flushTimer !== null || typeof setTimeout !== "function") return
  flushTimer = setTimeout(() => {
    flushTimer = null
    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
      try {
        window.requestIdleCallback(() => flushAnalyticsEvents(), { timeout: 2_000 })
        return
      } catch {}
    }
    flushAnalyticsEvents()
  }, FLUSH_INTERVAL_MS)
}

function sendBatch(events: NormalizedAnalyticsEvent[]): void {
  const body = JSON.stringify({ events })
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function"
      && navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" }))) return
  } catch {}
  try {
    if (typeof fetch === "function") {
      void fetch(ENDPOINT, {
        method: "POST", credentials: "same-origin", keepalive: true,
        headers: { "Content-Type": "application/json" }, body,
      }).catch(() => {})
    }
  } catch {}
}
export function flushAnalyticsEvents(): void {
  try {
    clearFlushTimer()
    while (buffer.length > 0) sendBatch(buffer.splice(0, ANALYTICS_MAX_BATCH_EVENTS))
  } catch {}
}
export function trackAnalyticsEvent(event: AnalyticsEventInput): void {
  try {
    if (typeof window === "undefined") return
    if (readAnalyticsConsent() === "denied" && !isPrivacyOptOutExempt(event.kind)) return
    const normalized = parseAnalyticsEvent(event, {
      actorId: getAnonActorId(),
      clientType: isTauri() ? (isMobile() ? "mobile" : "desktop") : "web",
      platform: detectPlatform(),
      appVersion: process.env.NEXT_PUBLIC_APP_VERSION ?? "",
      entrySource: detectEntrySource(),
    })
    if (!normalized) return
    if (buffer.length >= MAX_BUFFER_EVENTS) buffer.shift()
    buffer.push(normalized)
    ensureLifecycleAndSchedule()
  } catch {}
}
function resolveErrorCode(error: unknown, resolver?: (error: unknown) => string | undefined): string {
  try {
    const custom = resolver?.(error)
    if (custom) return custom
  } catch {}
  if (error instanceof Error && error.name === "AbortError") return "aborted"
  if (error instanceof Error && error.name === "TimeoutError") return "timeout"
  return "unknown_error"
}

export function measureAnalyticsOperation<T>(name: string, fn: () => T, meta?: MeasureAnalyticsOperationMeta): T {
  const start = nowMs()
  const record = (outcome: "ok" | "error", error?: unknown) => trackAnalyticsEvent({
    kind: "operation", name, outcome, durationMs: Math.max(0, nowMs() - start),
    surface: meta?.surface, target: meta?.target, value: meta?.value, entrySource: meta?.entrySource,
    errorCode: outcome === "error" ? resolveErrorCode(error, meta?.errorCode) : undefined,
  })
  try {
    const result = fn()
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
      return (result as unknown as Promise<unknown>).then(
        (value) => {
          record("ok")
          return value
        },
        (error: unknown) => {
          record("error", error)
          throw error
        },
      ) as unknown as T
    }
    record("ok")
    return result
  } catch (error) {
    record("error", error)
    throw error
  }
}

export function resetAnalyticsFoundationForTests(): void {
  clearFlushTimer()
  buffer.length = 0
  cachedAnonId = null
  if (lifecycleBound && typeof window !== "undefined" && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleVisibilityChange)
    window.removeEventListener("pagehide", flushAnalyticsEvents)
  }
  lifecycleBound = false
}
