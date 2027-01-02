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
import { resetAnalyticsTimerFetchReadySignals } from "@/lib/analytics-timer-signals"

const ENDPOINT = "/api/analytics/events"
const ANON_KEY = "alook:analytics-anon-id"
const ACCOUNT_SWITCH_KEY = "alook:account-switch-started-at"
const DAU_PREFIX = "alook:wae-dau:"
const MAX_BUFFER_EVENTS = 64
const FLUSH_INTERVAL_MS = 5_000
const MAX_PENDING_TIMERS = 16
const PENDING_TIMER_TTL_MS = 60_000
const POINTERDOWN_CLICK_FALLBACK_MS = 400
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

export type AnalyticsTimerMeta = {
  surface?: string
  target?: string
  entrySource?: string
  preserve?: string
  matchId?: string
  /** When true, reuse an already-active pointerdown timer for the same (name, matchId) so startedAt stays at pointerdown. */
  preservePointerDown?: boolean
  pointerDown?: boolean
  /** Defaults to true. Set false on high-frequency warm timers (e.g. search.query) to avoid 3x event amplification. */
  emitPhaseSpans?: boolean
  /** Optional explicit chunk-cold flag so warm chunks with cold data never emit bogus ui.span.chunk. */
  coldChunk?: boolean
  /** Optional pre-mount elapsed ms anchored at navigationStart (emitted as ui.span.pre_mount on ok). */
  preMountMs?: number
  /** Optional auto-timeout duration; fires outcome="timeout" if still pending and clears on finish/cancel/reset. */
  timeoutMs?: number
  /** Error code emitted when timeoutMs elapses (defaults to "timeout"). */
  timeoutErrorCode?: string
  allowHiddenStart?: boolean
}
export type AnalyticsTimerPhase = "chunk_ready" | "fetch_start" | "fetch_ready" | "runtime_boot_ready"
type PendingTimer = {
  token: number
  name: string
  startedAt: number
  surface?: string
  target?: string
  entrySource?: string
  matchId?: string
  pointerDown?: boolean
  emitPhaseSpans?: boolean
  preMountMs?: number
  detachPointerDown?: () => void
  timeoutHandle?: ReturnType<typeof setTimeout>
  chunkReadyAt?: number
  fetchStartAt?: number
  fetchReadyAt?: number
  runtimeBootReadyAt?: number
  coldChunk?: boolean
  coldFetch?: boolean
  allowHiddenStart?: boolean
}
type PendingRafEntry = { token: number; matchId?: string; cancel: () => void }

const buffer: NormalizedAnalyticsEvent[] = []
const pendingTimers = new Map<string, PendingTimer>()
const pendingRafs = new Map<string, PendingRafEntry>()
const accountResetListeners = new Set<() => void>()
let timerSeq = 0
let flushTimer: ReturnType<typeof setTimeout> | null = null
let idleHandle: number | null = null
let cachedAnonId: string | null = null
let cachedPlatform: AnalyticsPlatform | null = null
let lastDauAccountId: string | null = null
let lifecycleBound = false
let bootPreMountConsumed = false
let pendingAccountSwitch: { startedAtEpochMs: number; mode: "in_app" | "reload" } | null = null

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

function detachTimerPointerDown(entry: PendingTimer | undefined): void {
  const detach = entry?.detachPointerDown
  if (!detach) return
  entry.detachPointerDown = undefined
  detach()
}

function clearTimerTimeout(entry: PendingTimer | undefined): void {
  if (!entry?.timeoutHandle) return
  clearTimeout(entry.timeoutHandle)
  entry.timeoutHandle = undefined
}

function detachTimer(entry: PendingTimer | undefined): void {
  detachTimerPointerDown(entry)
  clearTimerTimeout(entry)
}

function clearPendingTimers(): void {
  for (const entry of pendingTimers.values()) detachTimer(entry)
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

function isWebKitBeacon(): boolean {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent ?? "" : ""
  if (!ua || /jsdom/i.test(ua)) return false
  if (/(?:iPhone|iPad|iPod)/i.test(ua)) return true
  return /AppleWebKit/i.test(ua) && !/Chrome|Chromium|Edg|Android/i.test(ua)
}

function sendBatch(events: NormalizedAnalyticsEvent[]): void {
  const body = JSON.stringify({ events })
  try {
    if (
      typeof navigator !== "undefined"
      && typeof navigator.sendBeacon === "function"
      && navigator.sendBeacon(
        ENDPOINT,
        isWebKitBeacon() ? body : new Blob([body], { type: "application/json" }),
      )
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

export function isUiPerfTelemetryAllowed(): boolean {
  return (
    typeof window !== "undefined"
    && !isEmbeddedAnalyticsContext()
    && readAnalyticsConsent() !== "denied"
  )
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
  const entry = pendingRafs.get(key)
  if (!entry) return
  pendingRafs.delete(key)
  try {
    entry.cancel()
  } catch {}
}

export function scheduleAnalyticsPostPaint(
  key: string,
  onPaint: (metrics: { frame2At: number; worstFrameMs: number }) => void,
  opts?: { token?: number; matchId?: string; paintStartAt?: number; requireVisible?: boolean },
): boolean {
  const token = opts?.token ?? ++timerSeq
  const clear = () => { if (pendingRafs.get(key)?.token === token) pendingRafs.delete(key) }
  try {
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return false
    const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden"
    if (opts?.requireVisible !== false && isHidden()) return false
    ensureLifecycle()
    cancelPendingRaf(key)
    if (pendingRafs.size >= MAX_PENDING_TIMERS) cancelPendingRaf(pendingRafs.keys().next().value!)
    const paintStartAt = opts?.paintStartAt ?? analyticsNowMs()
    let raf1: number | null = null
    let raf2: number | null = null
    let cancelled = false
    const cancel = () => {
      cancelled = true
      try {
        if (raf1 !== null) window.cancelAnimationFrame?.(raf1)
        if (raf2 !== null) window.cancelAnimationFrame?.(raf2)
      } catch {}
    }
    const finish = (frame2At: number, worstFrameMs: number) => {
      clear()
      try { onPaint({ frame2At, worstFrameMs }) } catch {}
    }
    pendingRafs.set(key, { token, matchId: opts?.matchId, cancel })
    raf1 = window.requestAnimationFrame(() => {
      raf1 = null
      if (cancelled) return
      if (isHidden()) return clear()
      const frame1At = analyticsNowMs()
      try {
        raf2 = window.requestAnimationFrame(() => {
          raf2 = null
          if (cancelled) return
          if (isHidden()) return clear()
          const frame2At = analyticsNowMs()
          finish(frame2At, Math.max(0, frame1At - paintStartAt, frame2At - frame1At))
        })
      } catch { finish(frame1At, Math.max(0, frame1At - paintStartAt)) }
    })
    return true
  } catch {
    clear()
    return false
  }
}

function clampAnalyticsValue(raw: number | undefined): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined
  return Math.min(ANALYTICS_PUBLIC_MAX_VALUE, Math.max(0, Math.round(raw)))
}

export function peekAnalyticsTimerToken(key: string, matchId?: string): number {
  const entry = pendingTimers.get(key)
  if (!entry) return 0
  if (entry.matchId && matchId !== entry.matchId) return 0
  return entry.token
}

export function hasPendingAnalyticsTimer(key: string): boolean {
  return pendingTimers.has(key)
}

export function isAnalyticsTimerFetchReady(key: string, matchId?: string): boolean {
  const entry = pendingTimers.get(key)
  if (!entry || (entry.matchId && matchId !== entry.matchId)) return false
  return entry.fetchReadyAt !== undefined
}

export function claimPointerDownAnalyticsTimer(key: string, matchId?: string): number {
  const entry = pendingTimers.get(key)
  if (!entry || (entry.matchId && matchId !== entry.matchId)) return 0
  if (entry.pointerDown) {
    entry.pointerDown = false
    detachTimerPointerDown(entry)
  }
  return entry.token
}

export function startAnalyticsTimer(key: string, name: string, meta?: AnalyticsTimerMeta): number {
  try {
    if (typeof window === "undefined" || !key || !name) return 0
    if (!meta?.allowHiddenStart && typeof document !== "undefined" && document.visibilityState === "hidden") return 0
    ensureLifecycle()
    const now = analyticsNowMs()
    for (const [k, e] of pendingTimers) {
      if (now - e.startedAt > PENDING_TIMER_TTL_MS) {
        detachTimer(e)
        pendingTimers.delete(k)
      }
    }
    const cur = pendingTimers.get(key)
    if (
      meta?.preserve
      && cur?.name === name
      && (meta.preserve === "*" ? !cur.matchId : cur.surface === meta.preserve)
    ) {
      if (meta.preserve === "*" && meta.surface) cur.surface = meta.surface
      if (meta.matchId && !cur.matchId) cur.matchId = meta.matchId
      return cur.token
    }
    if (
      meta?.preservePointerDown
      && cur?.pointerDown
      && (!meta.matchId || !cur.matchId || cur.matchId === meta.matchId)
      && now - cur.startedAt <= 2_500
    ) {
      cur.pointerDown = false
      detachTimerPointerDown(cur)
      cur.name = name
      if (meta.surface) cur.surface = meta.surface
      if (meta.coldChunk !== undefined && cur.coldChunk === undefined) cur.coldChunk = meta.coldChunk
      if (meta.target && !(cur.coldChunk && meta.target === "warm")) cur.target = meta.target
      if (meta.matchId && !cur.matchId) cur.matchId = meta.matchId
      if (meta.emitPhaseSpans !== undefined) cur.emitPhaseSpans = meta.emitPhaseSpans
      return cur.token
    }
    cancelPendingRaf(key)
    detachTimer(cur)
    pendingTimers.delete(key)
    while (pendingTimers.size >= MAX_PENDING_TIMERS) {
      const oldestKey = pendingTimers.keys().next().value!
      detachTimer(pendingTimers.get(oldestKey))
      pendingTimers.delete(oldestKey)
    }
    const token = ++timerSeq
    const entry: PendingTimer = {
      token,
      name,
      startedAt: now,
      surface: meta?.surface,
      target: meta?.target,
      entrySource: meta?.entrySource,
      matchId: meta?.matchId,
      pointerDown: meta?.pointerDown,
      emitPhaseSpans: meta?.emitPhaseSpans,
      coldChunk: meta?.coldChunk,
      preMountMs: meta?.preMountMs,
      allowHiddenStart: meta?.allowHiddenStart,
    }
    if (meta?.timeoutMs && meta.timeoutMs > 0) {
      entry.timeoutHandle = setTimeout(() => {
        const active = pendingTimers.get(key)
        if (active?.token !== token) return
        active.timeoutHandle = undefined
        finishAnalyticsTimer(key, {
          matchId: active.matchId,
          outcome: "timeout",
          errorCode: meta.timeoutErrorCode ?? "timeout",
        })
      }, meta.timeoutMs)
    }
    pendingTimers.set(key, entry)
    return token
  } catch {
    return 0
  }
}

export function markAnalyticsTimerPhase(
  key: string,
  phase: AnalyticsTimerPhase,
  matchId?: string,
): void {
  const entry = pendingTimers.get(key)
  if (!entry) return
  if (entry.matchId && matchId !== entry.matchId) return
  const now = analyticsNowMs()
  if (phase === "chunk_ready") {
    if (entry.coldChunk === undefined && (entry.target === "cold" || entry.target === "cold_chunk")) {
      entry.coldChunk = true
    }
    if (entry.coldChunk) entry.chunkReadyAt ??= now
    return
  }
  if (phase === "fetch_start") {
    entry.coldFetch = true
    entry.fetchStartAt ??= now
    if (!entry.target || entry.target === "warm") entry.target = "cold"
    return
  }
  if (phase === "runtime_boot_ready") {
    entry.runtimeBootReadyAt ??= now
    return
  }
  clearTimerTimeout(entry)
  if (entry.coldFetch) entry.fetchReadyAt ??= now
}

export function cancelAnalyticsTimer(key: string, token?: number, matchId?: string): void {
  const cur = pendingTimers.get(key)
  const matchesCur = token !== undefined
    ? cur?.token === token
    : matchId !== undefined
      ? cur?.matchId === matchId
      : Boolean(cur)
  if (matchesCur) {
    detachTimer(cur)
    pendingTimers.delete(key)
  }
  const raf = pendingRafs.get(key)
  const matchesRaf = token !== undefined
    ? raf?.token === token
    : matchId !== undefined
      ? raf?.matchId === matchId
      : Boolean(raf)
  if (matchesRaf) cancelPendingRaf(key)
}

function cancelPointerDownAnalyticsTimer(key: string, token: number): void {
  const cur = pendingTimers.get(key)
  if (cur?.token === token && cur.pointerDown) {
    detachTimerPointerDown(cur)
    pendingTimers.delete(key)
    if (pendingRafs.get(key)?.token === token) cancelPendingRaf(key)
  }
}

export function isPrimaryUnmodifiedPointerDown(event: {
  button: number
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  defaultPrevented: boolean
}): boolean {
  return (
    !event.defaultPrevented
    && event.button === 0
    && !event.metaKey
    && !event.ctrlKey
    && !event.shiftKey
    && !event.altKey
  )
}

export function startPointerDownAnalyticsTimer(
  key: string,
  name: string,
  meta: Omit<AnalyticsTimerMeta, "pointerDown" | "preservePointerDown">,
): number {
  const token = startAnalyticsTimer(key, name, { ...meta, pointerDown: true })
  if (!token || typeof window === "undefined") return token
  let cleanupTimer: ReturnType<typeof setTimeout> | null = null
  const detach = () => {
    if (typeof window !== "undefined") {
      window.removeEventListener("pointercancel", cancelNow, true)
      window.removeEventListener("dragstart", cancelNow, true)
      window.removeEventListener("pointerup", scheduleFallbackCancel, true)
      window.removeEventListener("blur", cancelNow)
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
    if (cleanupTimer !== null) {
      clearTimeout(cleanupTimer)
      cleanupTimer = null
    }
  }
  const cancelNow = () => {
    detach()
    cancelPointerDownAnalyticsTimer(key, token)
  }
  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") cancelNow()
  }
  const scheduleFallbackCancel = () => {
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerup", scheduleFallbackCancel, true)
    }
    cleanupTimer = setTimeout(() => {
      cleanupTimer = null
      cancelNow()
    }, POINTERDOWN_CLICK_FALLBACK_MS)
  }
  const entry = pendingTimers.get(key)
  if (entry?.token === token) entry.detachPointerDown = detach
  window.addEventListener("pointercancel", cancelNow, true)
  window.addEventListener("dragstart", cancelNow, true)
  window.addEventListener("pointerup", scheduleFallbackCancel, true)
  window.addEventListener("blur", cancelNow)
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange)
  }
  return token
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

export function readInitialBootPreMountMs(): number | undefined {
  try {
    if (bootPreMountConsumed || typeof window === "undefined") return undefined
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      bootPreMountConsumed = true
      return undefined
    }
    if (typeof performance === "undefined" || typeof performance.now !== "function") return undefined
    const nav = performance.getEntriesByType?.("navigation")?.[0] as PerformanceNavigationTiming | undefined
    bootPreMountConsumed = true
    if (nav?.name) {
      const initialPath = new URL(nav.name, window.location.origin).pathname
      if (initialPath !== "/c" && !initialPath.startsWith("/c/")) return undefined
    }
    const ms = nav && Number.isFinite(nav.startTime) ? performance.now() - nav.startTime : performance.now()
    if (!Number.isFinite(ms) || ms < 0 || ms > PENDING_TIMER_TTL_MS) return undefined
    return Math.round(ms)
  } catch {
    return undefined
  }
}

export function markAccountSwitchPending(mode: "in_app" | "reload" = "in_app"): void {
  try {
    const nowEpoch = Date.now()
    if (
      mode === "in_app"
      && pendingAccountSwitch
      && nowEpoch - pendingAccountSwitch.startedAtEpochMs >= 0
      && nowEpoch - pendingAccountSwitch.startedAtEpochMs <= PENDING_TIMER_TTL_MS
    ) {
      return
    }
    pendingAccountSwitch = { startedAtEpochMs: nowEpoch, mode }
    if (mode === "reload" && typeof window !== "undefined") {
      window.sessionStorage?.setItem(ACCOUNT_SWITCH_KEY, String(nowEpoch))
    }
  } catch {}
}

export function claimAccountSwitchTimer(viewerId: string): number {
  try {
    if (typeof window === "undefined" || !viewerId) return 0
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      pendingAccountSwitch = null
      try { window.sessionStorage?.removeItem(ACCOUNT_SWITCH_KEY) } catch {}
      return 0
    }
    let handoff = pendingAccountSwitch
    pendingAccountSwitch = null
    if (!handoff) {
      try {
        const raw = window.sessionStorage?.getItem(ACCOUNT_SWITCH_KEY)
        if (raw) {
          window.sessionStorage?.removeItem(ACCOUNT_SWITCH_KEY)
          const parsed = Number(raw)
          if (Number.isFinite(parsed) && parsed > 0) {
            handoff = { startedAtEpochMs: parsed, mode: "reload" }
          }
        }
      } catch {}
    } else if (handoff.mode === "reload") {
      try { window.sessionStorage?.removeItem(ACCOUNT_SWITCH_KEY) } catch {}
    }
    if (!handoff) return 0
    const elapsedMs = Date.now() - handoff.startedAtEpochMs
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > PENDING_TIMER_TTL_MS) return 0
    const token = startAnalyticsTimer("account_switch.converge", "account_switch.converge", {
      surface: "community",
      target: handoff.mode,
      matchId: viewerId,
    })
    const entry = pendingTimers.get("account_switch.converge")
    if (entry && entry.token === token) {
      entry.startedAt -= elapsedMs
    }
    return token
  } catch {
    return 0
  }
}

function emitTimerPhaseSpans(
  entry: PendingTimer,
  endAt: number,
  paintStartAt: number | undefined,
  worstFrameValue: number | undefined,
): void {
  if (entry.emitPhaseSpans === false || !isUiPerfTelemetryAllowed()) return
  const hasPreMount = typeof entry.preMountMs === "number"
    && Number.isFinite(entry.preMountMs)
    && entry.preMountMs >= 0
    && entry.preMountMs <= PENDING_TIMER_TTL_MS
  if (
    !hasPreMount
    && !entry.coldChunk
    && !entry.coldFetch
    && entry.runtimeBootReadyAt === undefined
    && paintStartAt === undefined
  ) return
  if (hasPreMount) {
    trackAnalyticsEvent({
      kind: "operation",
      name: "ui.span.pre_mount",
      outcome: "ok",
      surface: entry.name,
      target: "pre_mount",
      entrySource: entry.entrySource,
      durationMs: entry.preMountMs,
      value: 1,
    })
  }
  if (entry.coldChunk && entry.chunkReadyAt !== undefined) {
    trackAnalyticsEvent({
      kind: "operation",
      name: "ui.span.chunk",
      outcome: "ok",
      surface: entry.name,
      target: "chunk",
      entrySource: entry.entrySource,
      durationMs: Math.max(0, entry.chunkReadyAt - entry.startedAt),
      value: 1,
    })
  }
  if (entry.coldFetch) {
    const fetchStart = entry.fetchStartAt ?? entry.chunkReadyAt ?? entry.startedAt
    const fetchEnd = entry.fetchReadyAt ?? paintStartAt ?? endAt
    trackAnalyticsEvent({
      kind: "operation",
      name: "ui.span.fetch",
      outcome: "ok",
      surface: entry.name,
      target: "fetch",
      entrySource: entry.entrySource,
      durationMs: Math.max(0, fetchEnd - fetchStart),
      value: 1,
    })
  }
  if (entry.runtimeBootReadyAt !== undefined) {
    trackAnalyticsEvent({
      kind: "operation",
      name: "ui.span.runtime_boot",
      outcome: "ok",
      surface: entry.name,
      target: "runtime_boot",
      entrySource: entry.entrySource,
      durationMs: Math.max(0, entry.runtimeBootReadyAt - entry.startedAt),
      value: 1,
    })
  }
  if (paintStartAt !== undefined) {
    const baseUiStartAt = entry.coldFetch
      ? (entry.fetchReadyAt ?? entry.chunkReadyAt ?? entry.startedAt)
      : entry.coldChunk
        ? (entry.chunkReadyAt ?? entry.startedAt)
        : entry.startedAt
    const uiStartAt = entry.runtimeBootReadyAt !== undefined
      ? Math.max(baseUiStartAt, entry.runtimeBootReadyAt)
      : baseUiStartAt
    trackAnalyticsEvent({
      kind: "operation",
      name: "ui.span.render",
      outcome: "ok",
      surface: entry.name,
      target: "render",
      entrySource: entry.entrySource,
      durationMs: Math.max(0, paintStartAt - uiStartAt),
      value: 1,
    })
    trackAnalyticsEvent({
      kind: "operation",
      name: "ui.span.paint_gpu",
      outcome: "ok",
      surface: entry.name,
      target: "paint_gpu",
      entrySource: entry.entrySource,
      durationMs: Math.max(0, endAt - paintStartAt),
      ...(worstFrameValue !== undefined ? { value: worstFrameValue } : {}),
    })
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
    paintStartAt?: number
  },
): boolean {
  try {
    const entry = pendingTimers.get(key)
    if (!entry) return false
    if (entry.matchId && options?.matchId !== entry.matchId) return false
    detachTimer(entry)
    pendingTimers.delete(key)
    const now = analyticsNowMs()
    const elapsed = now - entry.startedAt
    if (elapsed < 0 || elapsed > PENDING_TIMER_TTL_MS) return false
    const outcome = options?.outcome ?? "ok"
    const emit = (endAt: number, paintStartAt: number | undefined, worstFrameMs?: number) => {
      const allowHidden = Boolean(entry.allowHiddenStart && outcome !== "ok")
      if (!allowHidden && typeof document !== "undefined" && document.visibilityState === "hidden") return
      const ms = endAt - entry.startedAt
      if (ms < 0 || ms > PENDING_TIMER_TTL_MS) return
      const resolvedValue = clampAnalyticsValue(options?.value ?? worstFrameMs)
      trackAnalyticsEvent({
        kind: "operation",
        name: entry.name,
        outcome,
        errorCode: options?.errorCode,
        surface: entry.surface ?? options?.surface,
        target: options?.target ?? entry.target,
        entrySource: entry.entrySource,
        durationMs: ms,
        ...(resolvedValue !== undefined ? { value: resolvedValue } : {}),
      })
      if (outcome === "ok") {
        emitTimerPhaseSpans(entry, endAt, paintStartAt, resolvedValue)
      }
    }
    const paintStartAt = options?.paintStartAt ?? now
    if (options?.afterPaint && typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      scheduleAnalyticsPostPaint(key, ({ frame2At, worstFrameMs }) => emit(frame2At, paintStartAt, worstFrameMs),
        { token: entry.token, matchId: entry.matchId, paintStartAt, requireVisible: false })
    } else emit(now, options?.paintStartAt)
    return true
  } catch {
    return false
  }
}

export function onAnalyticsAccountReset(listener: () => void): void { accountResetListeners.add(listener) }
export function clearAnalyticsAccountState(): void {
  lastDauAccountId = null
  clearPendingTimers()
  for (const fn of accountResetListeners) try { fn() } catch {}
}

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
  bootPreMountConsumed = false
  pendingAccountSwitch = null
  resetAnalyticsTimerFetchReadySignals()
  try {
    if (typeof window !== "undefined") window.sessionStorage?.removeItem(ACCOUNT_SWITCH_KEY)
  } catch {}
  if (lifecycleBound && typeof window !== "undefined" && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleVisibilityChange)
    window.removeEventListener("pagehide", flushAnalyticsEvents)
  }
  lifecycleBound = false
}
