"use client"

import { useCallback, useEffect, useRef } from "react"
import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics"
import {
  analyticsNowMs,
  isUiPerfTelemetryAllowed,
  trackAnalyticsEvent,
} from "@/lib/analytics-foundation"

export const COMPOSER_IME_LAG_THRESHOLD_MS = 100
export const MAX_COMPOSER_IME_LAG_EVENTS_PER_SESSION = 10
export const MAX_COMPOSER_IME_SAMPLE_MS = 15_000

let sessionEmittedCount = 0

export function resetComposerImeTelemetryForTests(): void {
  sessionEmittedCount = 0
}

type ActiveCompositionSample = {
  startedAt: number
  lastFrameAt: number
  worstFrameMs: number
  rafId: number | null
  visibilityListener: (() => void) | null
}

function stopSample(sample: ActiveCompositionSample): void {
  if (sample.rafId !== null) {
    try {
      window.cancelAnimationFrame?.(sample.rafId)
    } catch {}
    sample.rafId = null
  }
  if (sample.visibilityListener && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", sample.visibilityListener)
    sample.visibilityListener = null
  }
}

export function useComposerImeTelemetry(): {
  onCompositionStart: () => void
  onCompositionEnd: () => void
} {
  const activeRef = useRef<ActiveCompositionSample | null>(null)

  const clearActive = useCallback(() => {
    const current = activeRef.current
    if (!current) return
    activeRef.current = null
    stopSample(current)
  }, [])

  useEffect(() => clearActive, [clearActive])

  const onCompositionStart = useCallback(() => {
    clearActive()
    if (sessionEmittedCount >= MAX_COMPOSER_IME_LAG_EVENTS_PER_SESSION) return
    if (!isUiPerfTelemetryAllowed()) return
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return

    const now = analyticsNowMs()
    const sample: ActiveCompositionSample = {
      startedAt: now,
      lastFrameAt: now,
      worstFrameMs: 0,
      rafId: null,
      visibilityListener: null,
    }
    activeRef.current = sample

    if (typeof document !== "undefined") {
      const onVisibility = () => {
        if (document.visibilityState === "hidden" && activeRef.current === sample) {
          clearActive()
        }
      }
      sample.visibilityListener = onVisibility
      document.addEventListener("visibilitychange", onVisibility)
    }

    const tick = () => {
      sample.rafId = null
      if (activeRef.current !== sample) return
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        clearActive()
        return
      }
      const frameNow = analyticsNowMs()
      if (frameNow - sample.startedAt >= MAX_COMPOSER_IME_SAMPLE_MS) {
        clearActive()
        return
      }
      const delta = frameNow - sample.lastFrameAt
      if (delta > sample.worstFrameMs) sample.worstFrameMs = delta
      sample.lastFrameAt = frameNow
      try {
        sample.rafId = window.requestAnimationFrame(tick)
      } catch {
        clearActive()
      }
    }

    try {
      sample.rafId = window.requestAnimationFrame(tick)
    } catch {
      clearActive()
    }
  }, [clearActive])

  const onCompositionEnd = useCallback(() => {
    const sample = activeRef.current
    if (!sample) return
    activeRef.current = null
    stopSample(sample)
    if (!isUiPerfTelemetryAllowed()) return
    if (sessionEmittedCount >= MAX_COMPOSER_IME_LAG_EVENTS_PER_SESSION) return
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return

    const now = analyticsNowMs()
    const totalMs = now - sample.startedAt
    if (totalMs < 0 || totalMs >= MAX_COMPOSER_IME_SAMPLE_MS) return
    const worstFrameMs = Math.max(sample.worstFrameMs, now - sample.lastFrameAt)
    if (worstFrameMs <= COMPOSER_IME_LAG_THRESHOLD_MS) return

    sessionEmittedCount += 1
    trackAnalyticsEvent({
      kind: "operation",
      name: "ui.composer_ime_lag",
      surface: "composer",
      target: "ime",
      outcome: "ok",
      durationMs: Math.round(totalMs),
      value: Math.min(ANALYTICS_PUBLIC_MAX_VALUE, Math.max(1, Math.round(worstFrameMs))),
    })
  }, [])

  return { onCompositionStart, onCompositionEnd }
}
