"use client"

import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics"
import {
  analyticsNowMs,
  isUiPerfTelemetryAllowed,
  trackAnalyticsEvent,
} from "@/lib/analytics-foundation"

export const SLOW_INTERACTION_THRESHOLD_MS = 150
export const MAX_SLOW_INTERACTIONS_PER_SESSION = 15
export const SLOW_INTERACTION_COOLDOWN_MS = 1_000

const ALLOWED_INTERACTION_TYPES = new Set<string>([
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

export function resetSlowInteractionTelemetryForTests(): void {
  sessionEmittedCount = 0
  lastEmittedAt = Number.NEGATIVE_INFINITY
}

function resolveRouteSurface(): "community" | "public" {
  const pathname = typeof window !== "undefined" ? window.location?.pathname ?? "" : ""
  return pathname === "/c" || pathname.startsWith("/c/") ? "community" : "public"
}

function sanitizeInteractionType(rawName: unknown): string {
  return typeof rawName === "string" && ALLOWED_INTERACTION_TYPES.has(rawName)
    ? rawName
    : "other"
}

function isDiscreteInteractionEntry(entry: PerformanceEntry): boolean {
  if ("interactionId" in entry) {
    const id = (entry as PerformanceEntry & { interactionId?: unknown }).interactionId
    if (typeof id === "number" && id === 0) return false
  }
  return true
}

export function attachSlowInteractionTelemetry(): () => void {
  if (!isUiPerfTelemetryAllowed()) return () => {}
  if (sessionEmittedCount >= MAX_SLOW_INTERACTIONS_PER_SESSION) return () => {}
  if (typeof PerformanceObserver !== "function") return () => {}
  const supported = PerformanceObserver.supportedEntryTypes
  if (!Array.isArray(supported) || !supported.includes("event")) return () => {}

  let observer: PerformanceObserver | null = null
  const disconnect = () => {
    if (!observer) return
    try {
      observer.disconnect()
    } catch {}
    observer = null
  }

  try {
    observer = new PerformanceObserver((list) => {
      if (!isUiPerfTelemetryAllowed()) {
        disconnect()
        return
      }
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      for (const entry of list.getEntries()) {
        if (sessionEmittedCount >= MAX_SLOW_INTERACTIONS_PER_SESSION) {
          disconnect()
          return
        }
        if (!isDiscreteInteractionEntry(entry)) continue
        const duration = entry.duration
        if (
          typeof duration !== "number"
          || !Number.isFinite(duration)
          || duration < SLOW_INTERACTION_THRESHOLD_MS
        ) {
          continue
        }
        const now = analyticsNowMs()
        if (now - lastEmittedAt < SLOW_INTERACTION_COOLDOWN_MS) continue
        lastEmittedAt = now
        sessionEmittedCount += 1
        const durationMs = Math.round(duration)
        trackAnalyticsEvent({
          kind: "operation",
          name: "ui.slow_interaction",
          surface: resolveRouteSurface(),
          target: sanitizeInteractionType(entry.name),
          outcome: "ok",
          durationMs,
          value: Math.min(ANALYTICS_PUBLIC_MAX_VALUE, Math.max(1, durationMs)),
        })
        if (sessionEmittedCount >= MAX_SLOW_INTERACTIONS_PER_SESSION) {
          disconnect()
          return
        }
      }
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
