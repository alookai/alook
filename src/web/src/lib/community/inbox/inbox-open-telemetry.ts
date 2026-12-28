"use client"

import { useEffect } from "react"
import { ANALYTICS_PUBLIC_MAX_VALUE, type AnalyticsEventOutcome } from "@alook/shared/analytics"
import {
  analyticsNowMs,
  cancelAnalyticsTimer,
  finishAnalyticsTimer,
  startAnalyticsTimer,
} from "@/lib/analytics-foundation"

export type InboxOpenSurface = "desktop" | "mobile"
export type InboxOpenTarget = "warm" | "cold_chunk" | "cold_messages"

const TIMER_KEY = "inbox.open"
const EVENT_NAME = "inbox.open"

type ActiveInboxOpen = {
  token: number
  startedAt: number
  coldChunk: boolean
  coldMessages: boolean
  worstFrameMs: number
  lastFrameAt: number
  completing: boolean
  rafId: number | null
  finishRafId: number | null
  observer: PerformanceObserver | null
}

let activeOpen: ActiveInboxOpen | null = null

function stopSampling(entry: ActiveInboxOpen): void {
  if (entry.rafId !== null) {
    window.cancelAnimationFrame?.(entry.rafId)
    entry.rafId = null
  }
  if (entry.finishRafId !== null) {
    window.cancelAnimationFrame?.(entry.finishRafId)
    entry.finishRafId = null
  }
  if (entry.observer) {
    try {
      entry.observer.disconnect()
    } catch {}
    entry.observer = null
  }
}

function attachFrameSamplers(entry: ActiveInboxOpen): void {
  if (typeof window === "undefined") return
  if (typeof PerformanceObserver === "function") {
    const supported = PerformanceObserver.supportedEntryTypes
    if (Array.isArray(supported) && supported.includes("long-animation-frame")) {
      try {
        const observer = new PerformanceObserver((list) => {
          if (activeOpen !== entry) return
          for (const item of list.getEntries()) {
            if (item.startTime + item.duration >= entry.startedAt && item.duration > entry.worstFrameMs) {
              entry.worstFrameMs = item.duration
            }
          }
        })
        observer.observe({ type: "long-animation-frame", buffered: false })
        entry.observer = observer
      } catch {}
    }
  }
  if (typeof window.requestAnimationFrame === "function") {
    const tick = () => {
      if (activeOpen !== entry || entry.completing) return
      const now = analyticsNowMs()
      const delta = now - entry.lastFrameAt
      if (delta > entry.worstFrameMs) entry.worstFrameMs = delta
      entry.lastFrameAt = now
      entry.rafId = window.requestAnimationFrame(tick)
    }
    entry.rafId = window.requestAnimationFrame(tick)
  }
}

export function beginInboxOpenTelemetry(surface: InboxOpenSurface, coldChunk: boolean): number {
  if (activeOpen) {
    stopSampling(activeOpen)
    cancelAnalyticsTimer(TIMER_KEY, activeOpen.token)
    activeOpen = null
  }
  const token = startAnalyticsTimer(TIMER_KEY, EVENT_NAME, { surface })
  if (!token) return 0
  const now = analyticsNowMs()
  const entry: ActiveInboxOpen = {
    token,
    startedAt: now,
    coldChunk,
    coldMessages: false,
    worstFrameMs: 0,
    lastFrameAt: now,
    completing: false,
    rafId: null,
    finishRafId: null,
    observer: null,
  }
  activeOpen = entry
  attachFrameSamplers(entry)
  return token
}

export function markInboxOpenColdMessages(): void {
  if (activeOpen) activeOpen.coldMessages = true
}

export function completeInboxOpenTelemetry(outcome: AnalyticsEventOutcome = "ok"): boolean {
  const entry = activeOpen
  if (!entry || entry.completing) return false
  entry.completing = true
  if (entry.rafId !== null) {
    window.cancelAnimationFrame?.(entry.rafId)
    entry.rafId = null
  }
  const flush = () => {
    if (activeOpen !== entry) return
    const now = analyticsNowMs()
    const finalDelta = now - entry.lastFrameAt
    if (finalDelta > entry.worstFrameMs) entry.worstFrameMs = finalDelta
    const target: InboxOpenTarget = entry.coldChunk
      ? "cold_chunk"
      : entry.coldMessages
        ? "cold_messages"
        : "warm"
    const worstFrameMs = Math.min(
      ANALYTICS_PUBLIC_MAX_VALUE,
      Math.max(0, Math.round(entry.worstFrameMs)),
    )
    stopSampling(entry)
    activeOpen = null
    finishAnalyticsTimer(TIMER_KEY, { outcome, target, value: worstFrameMs })
  }
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    entry.finishRafId = window.requestAnimationFrame(() => {
      entry.finishRafId = null
      flush()
    })
  } else {
    flush()
  }
  return true
}

export function cancelInboxOpenTelemetry(): void {
  const entry = activeOpen
  if (!entry) return
  stopSampling(entry)
  activeOpen = null
  cancelAnalyticsTimer(TIMER_KEY, entry.token)
}

export function isInboxOpenTelemetryPending(): boolean {
  return activeOpen !== null
}

export function useInboxOpenTelemetryLifecycle(): void {
  useEffect(() => () => {
    cancelInboxOpenTelemetry()
  }, [])
}

export function useInboxMessagesOpenTelemetry({
  accessAllowed,
  loading,
  failed,
  empty,
  messageCount,
  flattenedCount,
}: {
  accessAllowed: boolean
  loading: boolean
  failed: boolean
  empty: boolean
  messageCount: number
  flattenedCount: number
}): void {
  useEffect(() => {
    if (!accessAllowed) {
      completeInboxOpenTelemetry("ok")
      return
    }
    if (loading && messageCount === 0) {
      markInboxOpenColdMessages()
      return
    }
    if (failed && messageCount === 0) {
      completeInboxOpenTelemetry("error")
      return
    }
    if (flattenedCount > 0 || empty) {
      completeInboxOpenTelemetry("ok")
    }
  }, [accessAllowed, empty, failed, flattenedCount, loading, messageCount])
}

export function useInboxUnreadsOpenTelemetry({
  hasEntries,
  activeEntryKind,
  liveUnreadMessages,
  hasCustomRenderer,
  hasFriendRequests,
  loading,
  error,
}: {
  hasEntries: boolean
  activeEntryKind: string | null
  liveUnreadMessages?: boolean
  hasCustomRenderer: boolean
  hasFriendRequests: boolean
  loading?: boolean
  error?: boolean
}): void {
  useEffect(() => {
    if (hasEntries) {
      if (activeEntryKind === "todo" || !liveUnreadMessages || hasCustomRenderer) {
        completeInboxOpenTelemetry("ok")
      }
      return
    }
    if (hasFriendRequests) {
      completeInboxOpenTelemetry("ok")
      return
    }
    if (loading) {
      markInboxOpenColdMessages()
      return
    }
    completeInboxOpenTelemetry(error ? "error" : "ok")
  }, [activeEntryKind, error, hasCustomRenderer, hasEntries, hasFriendRequests, liveUnreadMessages, loading])
}
