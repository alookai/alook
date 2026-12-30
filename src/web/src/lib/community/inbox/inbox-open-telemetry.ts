"use client"

import { useEffect } from "react"
import { ANALYTICS_PUBLIC_MAX_VALUE, type AnalyticsEventOutcome } from "@alook/shared/analytics"
import { analyticsNowMs, finishAnalyticsTimer, markAnalyticsTimerPhase } from "@/lib/analytics-foundation"
import {
  cancelInboxOpenTelemetry,
  clearActiveInboxOpen,
  getActiveInboxOpen,
  INBOX_OPEN_TIMER_KEY,
  type ActiveInboxOpen,
} from "./inbox-open-telemetry-state"

type InboxOpenTarget = "warm" | "cold_chunk" | "cold_messages"

export const MAX_INBOX_OPEN_SAMPLE_MS = 15_000

function attachSamplers(entry: ActiveInboxOpen): void {
  if (entry.samplersAttached || typeof window === "undefined") return
  entry.samplersAttached = true
  if (entry.coldChunk) markAnalyticsTimerPhase(INBOX_OPEN_TIMER_KEY, "chunk_ready")
  let rafId: number | null = null
  let finishRafId: number | null = null
  let observer: PerformanceObserver | null = null
  let visibilityBound = false

  const handleVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      if (getActiveInboxOpen() === entry) cancelInboxOpenTelemetry()
    }
  }

  const cleanup = () => {
    if (rafId !== null) {
      window.cancelAnimationFrame?.(rafId)
      rafId = null
    }
    if (finishRafId !== null) {
      window.cancelAnimationFrame?.(finishRafId)
      finishRafId = null
    }
    if (observer) {
      try {
        observer.disconnect()
      } catch {}
      observer = null
    }
    if (visibilityBound && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibility)
      visibilityBound = false
    }
  }
  entry.cleanup = cleanup

  if (typeof document !== "undefined") {
    if (document.visibilityState === "hidden") {
      cancelInboxOpenTelemetry()
      return
    }
    document.addEventListener("visibilitychange", handleVisibility)
    visibilityBound = true
  }

  if (typeof PerformanceObserver === "function") {
    const supported = PerformanceObserver.supportedEntryTypes
    if (Array.isArray(supported) && supported.includes("long-animation-frame")) {
      try {
        observer = new PerformanceObserver((list) => {
          if (getActiveInboxOpen() !== entry) return
          for (const item of list.getEntries()) {
            if (
              item.startTime + item.duration >= entry.startedAt
              && item.duration > entry.worstFrameMs
            ) {
              entry.worstFrameMs = item.duration
            }
          }
        })
        observer.observe({ type: "long-animation-frame", buffered: true })
      } catch {}
    }
  }

  if (typeof window.requestAnimationFrame === "function") {
    const tick = () => {
      rafId = null
      if (getActiveInboxOpen() !== entry || entry.completing) return
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        cancelInboxOpenTelemetry()
        return
      }
      const now = analyticsNowMs()
      if (now - entry.startedAt >= MAX_INBOX_OPEN_SAMPLE_MS) {
        cancelInboxOpenTelemetry()
        return
      }
      const delta = now - entry.lastFrameAt
      if (delta > entry.worstFrameMs) entry.worstFrameMs = delta
      entry.lastFrameAt = now
      rafId = window.requestAnimationFrame(tick)
    }
    rafId = window.requestAnimationFrame(tick)
  }

  // Expose finish-rAF handle through cleanup closure when completeInboxOpenTelemetry runs.
  entry.cleanup = () => {
    cleanup()
  }
  const setFinishRaf = (id: number | null) => {
    finishRafId = id
  }
  const stopTick = () => {
    if (rafId !== null) {
      window.cancelAnimationFrame?.(rafId)
      rafId = null
    }
  }
  samplerControls.set(entry, { setFinishRaf, stopTick })
}

const samplerControls = new WeakMap<
  ActiveInboxOpen,
  { setFinishRaf: (id: number | null) => void; stopTick: () => void }
>()

export function markInboxOpenColdMessages(): void {
  const entry = getActiveInboxOpen()
  if (!entry) return
  attachSamplers(entry)
  if (getActiveInboxOpen() === entry) {
    entry.coldMessages = true
    markAnalyticsTimerPhase(INBOX_OPEN_TIMER_KEY, "fetch_start")
  }
}

export function completeInboxOpenTelemetry(outcome: AnalyticsEventOutcome = "ok"): boolean {
  const entry = getActiveInboxOpen()
  if (!entry || entry.completing) return false
  attachSamplers(entry)
  if (getActiveInboxOpen() !== entry) return false
  entry.completing = true
  if (entry.coldMessages) markAnalyticsTimerPhase(INBOX_OPEN_TIMER_KEY, "fetch_ready")
  const paintStartAt = analyticsNowMs()
  const controls = samplerControls.get(entry)
  controls?.stopTick()

  const recordFrameDelta = (now: number) => {
    const delta = now - entry.lastFrameAt
    if (delta > entry.worstFrameMs) entry.worstFrameMs = delta
    entry.lastFrameAt = now
  }

  const isInvalidSample = (now: number) =>
    (typeof document !== "undefined" && document.visibilityState === "hidden")
    || now - entry.startedAt >= MAX_INBOX_OPEN_SAMPLE_MS

  const flush = () => {
    if (getActiveInboxOpen() !== entry) return
    const now = analyticsNowMs()
    if (isInvalidSample(now)) {
      cancelInboxOpenTelemetry()
      return
    }
    recordFrameDelta(now)
    const target: InboxOpenTarget = entry.coldChunk
      ? "cold_chunk"
      : entry.coldMessages
        ? "cold_messages"
        : "warm"
    const worstFrameMs = Math.min(
      ANALYTICS_PUBLIC_MAX_VALUE,
      Math.max(0, Math.round(entry.worstFrameMs)),
    )
    const cleanup = entry.cleanup
    entry.cleanup = null
    cleanup?.()
    clearActiveInboxOpen(entry)
    finishAnalyticsTimer(INBOX_OPEN_TIMER_KEY, { outcome, target, value: worstFrameMs, paintStartAt })
  }

  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    const firstId = window.requestAnimationFrame(() => {
      controls?.setFinishRaf(null)
      if (getActiveInboxOpen() !== entry) return
      const now = analyticsNowMs()
      if (isInvalidSample(now)) {
        cancelInboxOpenTelemetry()
        return
      }
      recordFrameDelta(now)
      const secondId = window.requestAnimationFrame(() => {
        controls?.setFinishRaf(null)
        flush()
      })
      controls?.setFinishRaf(secondId)
    })
    controls?.setFinishRaf(firstId)
  } else {
    flush()
  }
  return true
}

function stampInboxOpenRenderPhases(readyToComplete: boolean): void {
  const pending = getActiveInboxOpen()
  if (!pending || pending.completing) return
  if (pending.coldChunk) markAnalyticsTimerPhase(INBOX_OPEN_TIMER_KEY, "chunk_ready")
  if (readyToComplete && pending.coldMessages) {
    markAnalyticsTimerPhase(INBOX_OPEN_TIMER_KEY, "fetch_ready")
  }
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
  // Stamp phase readiness at render entry so React render/commit cost maps to ui.span.render.
  stampInboxOpenRenderPhases(!accessAllowed || !(loading && messageCount === 0))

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
      return
    }
    // Terminal incomplete/abort/anchor window: settle cleanly so samplers never spin.
    completeInboxOpenTelemetry("cancelled")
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
  const readyToComplete = hasEntries
    ? activeEntryKind === "todo" || !liveUnreadMessages || hasCustomRenderer
    : hasFriendRequests || !loading
  stampInboxOpenRenderPhases(readyToComplete)

  useEffect(() => () => {
    const pending = getActiveInboxOpen()
    if (pending && !pending.completing) cancelInboxOpenTelemetry()
  }, [])

  useEffect(() => {
    const pending = getActiveInboxOpen()
    if (pending) attachSamplers(pending)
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
