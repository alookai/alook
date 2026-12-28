"use client"

import {
  ANALYTICS_ANON_PREFIX,
  ANALYTICS_MAX_BATCH_EVENTS,
  ANALYTICS_PUBLIC_MAX_VALUE,
  isPrivacyOptOutExempt,
  isValidAnalyticsSlug,
  isValidAnonymousActorId,
  parseAnalyticsEvent,
  type AnalyticsClientType,
  type AnalyticsEventInput,
  type AnalyticsEventOutcome,
  type AnalyticsPlatform,
  type NormalizedAnalyticsEvent,
} from "@alook/shared/analytics"
import { isMobile, isTauri } from "@alook/shared/mode"
import { isEmbeddedAnalyticsContext, readAnalyticsConsent } from "@/lib/analytics-consent"

const ENDPOINT = "/api/analytics/events"
const ANON_KEY = "alook:analytics-anon-id"
const DAU_PREFIX = "alook:wae-dau:"
const MAX_BUFFER_EVENTS = 64
const FLUSH_INTERVAL_MS = 5_000
const MAX_PENDING_TIMERS = 16
const PENDING_TIMER_TTL_MS = 60_000
const NATIVE_PLATFORMS = new Set<string>(["macos", "windows", "linux", "ios", "android"])
const UA_PLATFORMS: ReadonlyArray<[RegExp, AnalyticsPlatform]> = [
  [/(iphone|ipad|ipod)/i, "ios"],
  [/android/i, "android"],
  [/(macintosh|macintel|mac os)/i, "macos"],
  [/win/i, "windows"],
  [/linux/i, "linux"],
]

export interface MeasureAnalyticsOperationMeta {
  surface?: string
  target?: string
  value?: number
  entrySource?: string
  errorCode?: (error: unknown) => string | undefined
}

export type AnalyticsTimerMeta = { surface?: string; target?: string; entrySource?: string; preserve?: string; matchId?: string }
type PendingTimer = { token: number; name: string; startedAt: number; surface?: string; target?: string; entrySource?: string; matchId?: string }

const buffer: NormalizedAnalyticsEvent[] = []
const pendingTimers = new Map<string, PendingTimer>()
const pendingRafs = new Map<string, number>()
let timerSeq = 0
let flushTimer: ReturnType<typeof setTimeout> | null = null
let idleHandle: number | null = null
let cachedAnonId: string | null = null
let cachedPlatform: AnalyticsPlatform | null = null
let lastDauAccountId: string | null = null
let lifecycleBound = false

export function analyticsNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

function detectPlatform(): AnalyticsPlatform {
  if (cachedPlatform) return cachedPlatform
  const nativePlatform = typeof window !== "undefined"
    ? (window as Window & { __ALOOK_NATIVE_RUNTIME__?: { platform?: unknown } }).__ALOOK_NATIVE_RUNTIME__?.platform
    : undefined
  if (typeof nativePlatform === "string" && NATIVE_PLATFORMS.has(nativePlatform)) {
    cachedPlatform = nativePlatform as AnalyticsPlatform
    return cachedPlatform
  }
  const ua = typeof navigator !== "undefined"
    ? `${navigator.userAgent ?? ""} ${navigator.platform ?? ""}`
    : ""
  if (/(macintosh|macintel)/i.test(ua) && typeof navigator !== "undefined" && Number(navigator.maxTouchPoints ?? 0) > 1) {
    cachedPlatform = "ios"
    return cachedPlatform
  }
  cachedPlatform = UA_PLATFORMS.find(([re]) => re.test(ua))?.[1] ?? "web"
  return cachedPlatform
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
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (idleHandle !== null && typeof window !== "undefined" && typeof window.cancelIdleCallback === "function") {
    try {
      window.cancelIdleCallback(idleHandle)
    } catch {}
    idleHandle = null
  }
}

function clearPendingTimers(): void {
  pendingTimers.clear()
  for (const key of [...pendingRafs.keys()]) cancelPendingRaf(key)
}

function handleVisibilityChange(): void {
  if (typeof document === "undefined") return
  if (document.visibilityState === "hidden") {
    clearPendingTimers()
    flushAnalyticsEvents()
  } else if (document.visibilityState === "visible" && lastDauAccountId) trackDailyActivePing(lastDauAccountId)
}

function ensureLifecycle(schedule = false): void {
  ;(globalThis as { __alookResetAnalytics?: () => void }).__alookResetAnalytics = resetAnalyticsFoundationForTests
  if (!lifecycleBound && typeof window !== "undefined" && typeof document !== "undefined") {
    lifecycleBound = true
    try {
      document.addEventListener("visibilitychange", handleVisibilityChange)
      window.addEventListener("pagehide", flushAnalyticsEvents)
    } catch {}
  }
  if (!schedule || flushTimer !== null || idleHandle !== null || typeof setTimeout !== "function") return
  flushTimer = setTimeout(() => {
    flushTimer = null
    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
      try {
        idleHandle = window.requestIdleCallback(() => {
          idleHandle = null
          flushAnalyticsEvents()
        }, { timeout: 2_000 })
        return
      } catch {
        idleHandle = null
      }
    }
    flushAnalyticsEvents()
  }, FLUSH_INTERVAL_MS)
}

function sendBatch(events: NormalizedAnalyticsEvent[]): void {
  const body = JSON.stringify({ events })
  try {
    if (
      typeof navigator !== "undefined"
      && typeof navigator.sendBeacon === "function"
      && navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" }))
    ) {
      return
    }
  } catch {}
  try {
    if (typeof fetch === "function") {
      void fetch(ENDPOINT, {
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body,
      }).catch(() => {})
    }
  } catch {}
}

export function flushAnalyticsEvents(): void {
  try {
    clearFlushTimer()
    const denied = readAnalyticsConsent() === "denied"
    const pending = denied
      ? buffer.splice(0, buffer.length).filter((event) => isPrivacyOptOutExempt(event.kind))
      : buffer.splice(0, buffer.length)
    for (let i = 0; i < pending.length; i += ANALYTICS_MAX_BATCH_EVENTS) {
      sendBatch(pending.slice(i, i + ANALYTICS_MAX_BATCH_EVENTS))
    }
  } catch {}
}

function detectClientType(): AnalyticsClientType {
  return isTauri() ? (isMobile() ? "mobile" : "desktop") : "web"
}

export function trackAnalyticsEvent(event: AnalyticsEventInput): void {
  try {
    if (typeof window === "undefined" || isEmbeddedAnalyticsContext()) return
    if (readAnalyticsConsent() === "denied" && !isPrivacyOptOutExempt(event.kind)) return
    const normalized = parseAnalyticsEvent(event, {
      actorId: getAnonActorId(),
      clientType: detectClientType(),
      platform: detectPlatform(),
      appVersion: process.env.NEXT_PUBLIC_APP_VERSION ?? "",
      entrySource: detectEntrySource(),
    })
    if (!normalized) return
    if (buffer.length >= MAX_BUFFER_EVENTS) buffer.shift()
    buffer.push(normalized)
    ensureLifecycle(true)
  } catch {}
}

export function trackDailyActivePing(accountId: string, now?: number | Date): void {
  try {
    if (typeof window === "undefined" || !accountId || isEmbeddedAnalyticsContext()) return
    lastDauAccountId = accountId
    ensureLifecycle()
    if (readAnalyticsConsent() === "denied") return
    const ms = now instanceof Date ? now.getTime() : (now ?? Date.now())
    const day = new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10)
    const key = `${DAU_PREFIX}${accountId}:${detectClientType()}`
    if (window.localStorage.getItem(key) === day) return
    window.localStorage.setItem(key, day)
    trackAnalyticsEvent({ kind: "activity", name: "dau.ping" })
  } catch {}
}

function cancelPendingRaf(key: string): void {
  const id = pendingRafs.get(key)
  if (id !== undefined) { pendingRafs.delete(key); try { window.cancelAnimationFrame?.(id) } catch {} }
}

export function startAnalyticsTimer(key: string, name: string, meta?: AnalyticsTimerMeta): number {
  try {
    if (typeof window === "undefined" || !key || !name) return 0
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return 0
    ensureLifecycle()
    const now = analyticsNowMs()
    for (const [k, e] of pendingTimers) if (now - e.startedAt > PENDING_TIMER_TTL_MS) pendingTimers.delete(k)
    const cur = pendingTimers.get(key)
    if (meta?.preserve && cur?.name === name && cur.surface === meta.preserve) {
      if (meta.matchId && !cur.matchId) cur.matchId = meta.matchId
      return cur.token
    }
    cancelPendingRaf(key); pendingTimers.delete(key)
    while (pendingTimers.size >= MAX_PENDING_TIMERS) pendingTimers.delete(pendingTimers.keys().next().value!)
    const token = ++timerSeq
    pendingTimers.set(key, { token, name, startedAt: now, surface: meta?.surface, target: meta?.target, entrySource: meta?.entrySource, matchId: meta?.matchId })
    return token
  } catch { return 0 }
}

export function cancelAnalyticsTimer(key: string, token?: number): void {
  if (token !== undefined) { if (pendingTimers.get(key)?.token === token) pendingTimers.delete(key); return }
  pendingTimers.delete(key); cancelPendingRaf(key)
}

export function failAnalyticsTimer(key: string, error: unknown, token?: number): boolean {
  try {
    const entry = pendingTimers.get(key)
    if (!entry || (token !== undefined && entry.token !== token)) return false
    const { outcome, errorCode } = classifyOperationError(error)
    return finishAnalyticsTimer(key, { outcome, errorCode, matchId: entry.matchId })
  } catch {
    return false
  }
}

export function finishAnalyticsTimer(
  key: string,
  options?: {
    outcome?: AnalyticsEventOutcome
    errorCode?: string
    surface?: string
    target?: string
    value?: number
    afterPaint?: boolean
    matchId?: string
  },
): boolean {
  try {
    const entry = pendingTimers.get(key)
    if (!entry) return false
    if (entry.matchId && options?.matchId !== entry.matchId) return false
    pendingTimers.delete(key)
    const elapsed = analyticsNowMs() - entry.startedAt
    if (elapsed < 0 || elapsed > PENDING_TIMER_TTL_MS) return false
    const value = typeof options?.value === "number" && Number.isFinite(options.value)
      ? Math.min(ANALYTICS_PUBLIC_MAX_VALUE, Math.max(0, Math.round(options.value)))
      : undefined
    const emit = () => {
      const ms = analyticsNowMs() - entry.startedAt
      if (ms < 0 || ms > PENDING_TIMER_TTL_MS) return
      trackAnalyticsEvent({
        kind: "operation", name: entry.name, outcome: options?.outcome ?? "ok", errorCode: options?.errorCode,
        surface: entry.surface ?? options?.surface, target: options?.target ?? entry.target,
        entrySource: entry.entrySource, durationMs: ms, ...(value !== undefined ? { value } : {}),
      })
    }
    if (options?.afterPaint && typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      cancelPendingRaf(key)
      pendingRafs.set(key, window.requestAnimationFrame(() => { pendingRafs.delete(key); try { emit() } catch {} }))
    } else emit()
    return true
  } catch { return false }
}

export function clearAnalyticsAccountState(): void { lastDauAccountId = null; clearPendingTimers() }

export function classifyOperationError(
  error: unknown,
  resolver?: (error: unknown) => string | undefined,
): { outcome: Exclude<AnalyticsEventOutcome, "ok">; errorCode: string } {
  const errName = error && typeof error === "object" && "name" in error
    ? (error as { name?: unknown }).name
    : undefined
  const outcome: Exclude<AnalyticsEventOutcome, "ok"> =
    errName === "AbortError"
      ? "cancelled"
      : typeof errName === "string" && errName.endsWith("TimeoutError")
        ? "timeout"
        : "error"
  try {
    const custom = resolver?.(error)
    if (typeof custom === "string" && isValidAnalyticsSlug(custom)) {
      return { outcome, errorCode: custom }
    }
  } catch {}
  if (outcome === "cancelled") return { outcome, errorCode: "aborted" }
  if (outcome === "timeout") return { outcome, errorCode: "timeout" }
  if (error && typeof error === "object") {
    const rawCode = "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code.toLowerCase()
      : ""
    if (rawCode && isValidAnalyticsSlug(rawCode)) return { outcome, errorCode: rawCode }
    const status = "status" in error && typeof (error as { status?: unknown }).status === "number"
      ? (error as { status: number }).status
      : null
    if (status && Number.isInteger(status) && status >= 100 && status <= 599) {
      return { outcome, errorCode: `http_${status}` }
    }
  }
  return { outcome, errorCode: "unknown_error" }
}

export function measureAnalyticsOperation<T>(
  name: string,
  fn: () => T,
  meta?: MeasureAnalyticsOperationMeta,
): T {
  const start = analyticsNowMs()
  const recordOk = () => {
    trackAnalyticsEvent({
      kind: "operation",
      name,
      outcome: "ok",
      durationMs: Math.max(0, analyticsNowMs() - start),
      surface: meta?.surface,
      target: meta?.target,
      value: meta?.value,
      entrySource: meta?.entrySource,
    })
  }
  const recordError = (error: unknown) => {
    const classified = classifyOperationError(error, meta?.errorCode)
    trackAnalyticsEvent({
      kind: "operation",
      name,
      outcome: classified.outcome,
      errorCode: classified.errorCode,
      durationMs: Math.max(0, analyticsNowMs() - start),
      surface: meta?.surface,
      target: meta?.target,
      value: meta?.value,
      entrySource: meta?.entrySource,
    })
  }
  try {
    const result = fn()
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
      return (result as unknown as Promise<unknown>).then(
        (value) => {
          recordOk()
          return value
        },
        (error: unknown) => {
          recordError(error)
          throw error
        },
      ) as unknown as T
    }
    recordOk()
    return result
  } catch (error) {
    recordError(error)
    throw error
  }
}

export function resetAnalyticsFoundationForTests(): void {
  clearFlushTimer()
  clearAnalyticsAccountState()
  buffer.length = 0
  cachedAnonId = null
  cachedPlatform = null
  if (lifecycleBound && typeof window !== "undefined" && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleVisibilityChange)
    window.removeEventListener("pagehide", flushAnalyticsEvents)
  }
  lifecycleBound = false
}
