"use client"

import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics"
import {
  analyticsNowMs,
  isUiPerfTelemetryAllowed,
  trackAnalyticsEvent,
} from "@/lib/analytics-foundation"
import { reportLocaleBootTelemetry } from "@/lib/i18n/boot-telemetry"

const SLOW_INTERACTION_THRESHOLD_MS = 150
export const MAX_SLOW_INTERACTION_MS = 60_000
export const MAX_SLOW_INTERACTIONS_PER_SESSION = 15
export const SLOW_INTERACTION_COOLDOWN_MS = 1_000

const DISCRETE_INTERACTION_TYPES = new Set<string>([
  "click",
  "pointerdown",
  "pointerup",
  "keydown",
  "keyup",
  "keypress",
  "input",
  "beforeinput",
  "mousedown",
  "mouseup",
  "touchstart",
  "touchend",
  "submit",
  "change",
])

let sessionEmittedCount = 0
let lastEmittedAt = Number.NEGATIVE_INFINITY
let lastHiddenAt = Number.NEGATIVE_INFINITY
let lastVisibleAt = Number.NEGATIVE_INFINITY
let hiddenOrFrozen = false

export function resetSlowInteractionTelemetryForTests(): void {
  sessionEmittedCount = 0
  lastEmittedAt = Number.NEGATIVE_INFINITY
  lastHiddenAt = Number.NEGATIVE_INFINITY
  lastVisibleAt = Number.NEGATIVE_INFINITY
  hiddenOrFrozen = false
}

function resolveRouteSurface(): "community" | "public" {
  const pathname = typeof window !== "undefined" ? window.location?.pathname ?? "" : ""
  return pathname === "/c" || pathname.startsWith("/c/") ? "community" : "public"
}

function sanitizeInteractionType(rawName: unknown): string {
  return typeof rawName === "string" && DISCRETE_INTERACTION_TYPES.has(rawName)
    ? rawName
    : "other"
}

function isValidSlowInteraction(entry: PerformanceEntry, now: number): boolean {
  const duration = entry.duration
  if (
    typeof duration !== "number"
    || !Number.isFinite(duration)
    || duration <= 0
    || duration < SLOW_INTERACTION_THRESHOLD_MS
    || duration >= MAX_SLOW_INTERACTION_MS
  ) {
    return false
  }
  if (hiddenOrFrozen) return false
  if (lastHiddenAt > Number.NEGATIVE_INFINITY) {
    if (lastHiddenAt > lastVisibleAt) return false
    const startTime = entry.startTime
    const hasStartTime = typeof startTime === "number" && Number.isFinite(startTime) && startTime > 0
    if (hasStartTime) {
      if (startTime <= lastHiddenAt && startTime + duration >= lastHiddenAt) return false
      if (lastVisibleAt > Number.NEGATIVE_INFINITY && startTime <= lastVisibleAt) return false
    } else if (now - Math.max(lastHiddenAt, lastVisibleAt) < duration) {
      return false
    }
  }
  if ("interactionId" in entry) {
    const id = (entry as PerformanceEntry & { interactionId?: unknown }).interactionId
    if (typeof id === "number") return id > 0
  }
  return DISCRETE_INTERACTION_TYPES.has(entry.name)
}

export function attachSlowInteractionTelemetry(): () => void {
  if (!isUiPerfTelemetryAllowed()) return () => {}
  reportLocaleBootTelemetry(trackAnalyticsEvent)
  if (sessionEmittedCount >= MAX_SLOW_INTERACTIONS_PER_SESSION) return () => {}
  if (typeof PerformanceObserver !== "function") return () => {}
  const supported = PerformanceObserver.supportedEntryTypes
  if (!Array.isArray(supported) || !supported.includes("event")) return () => {}

  let observer: PerformanceObserver | null = null
  let listenersBound = false
  const markHidden = () => {
    hiddenOrFrozen = true
    lastHiddenAt = analyticsNowMs()
  }
  const markVisible = () => {
    hiddenOrFrozen = false
    if (lastHiddenAt > Number.NEGATIVE_INFINITY) lastVisibleAt = analyticsNowMs()
  }
  const onVisibilityChange = () => {
    if (typeof document === "undefined") return
    if (document.visibilityState === "hidden") markHidden()
    else if (document.visibilityState === "visible") markVisible()
  }
  const disconnect = () => {
    if (listenersBound) {
      listenersBound = false
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange)
        document.removeEventListener("freeze", markHidden)
        document.removeEventListener("resume", markVisible)
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", markHidden)
        window.removeEventListener("pageshow", markVisible)
      }
    }
    if (!observer) return
    try {
      observer.disconnect()
    } catch {}
    observer = null
  }

  try {
    if (typeof document !== "undefined") {
      if (document.visibilityState === "hidden") markHidden()
      document.addEventListener("visibilitychange", onVisibilityChange)
      document.addEventListener("freeze", markHidden)
      document.addEventListener("resume", markVisible)
      listenersBound = true
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", markHidden)
      window.addEventListener("pageshow", markVisible)
      listenersBound = true
    }
    observer = new PerformanceObserver((list) => {
      if (!isUiPerfTelemetryAllowed()) {
        disconnect()
        return
      }
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      if (sessionEmittedCount >= MAX_SLOW_INTERACTIONS_PER_SESSION) {
        disconnect()
        return
      }

      const now = analyticsNowMs()
      let slowest: PerformanceEntry | null = null
      for (const entry of list.getEntries()) {
        if (!isValidSlowInteraction(entry, now)) continue
        if (!slowest || entry.duration > slowest.duration) slowest = entry
      }
      if (!slowest) return

      if (now - lastEmittedAt < SLOW_INTERACTION_COOLDOWN_MS) return
      lastEmittedAt = now
      sessionEmittedCount += 1
      const durationMs = Math.round(slowest.duration)
      trackAnalyticsEvent({
        kind: "operation",
        name: "ui.slow_interaction",
        surface: resolveRouteSurface(),
        target: sanitizeInteractionType(slowest.name),
        outcome: "ok",
        durationMs,
        value: Math.min(ANALYTICS_PUBLIC_MAX_VALUE, Math.max(1, durationMs)),
      })
      if (sessionEmittedCount >= MAX_SLOW_INTERACTIONS_PER_SESSION) disconnect()
    })
    observer.observe({
      type: "event",
      durationThreshold: SLOW_INTERACTION_THRESHOLD_MS,
      buffered: false,
    } as PerformanceObserverInit)
  } catch {
    disconnect()
    return () => {}
  }

  return disconnect
}
