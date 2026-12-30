"use client"

import { useEffect } from "react"
import {
  analyticsNowMs,
  cancelAnalyticsTimer,
  peekAnalyticsTimerToken,
  startAnalyticsTimer,
  startPointerDownAnalyticsTimer,
} from "@/lib/analytics-foundation"

export type InboxOpenSurface = "desktop" | "mobile"

export const INBOX_OPEN_TIMER_KEY = "inbox.open"
const EVENT_NAME = "inbox.open"

export type ActiveInboxOpen = {
  token: number
  startedAt: number
  coldChunk: boolean
  coldMessages: boolean
  worstFrameMs: number
  lastFrameAt: number
  completing: boolean
  samplersAttached: boolean
  pointerDown?: boolean
  cleanup: (() => void) | null
}

let activeOpen: ActiveInboxOpen | null = null

export function getActiveInboxOpen(): ActiveInboxOpen | null {
  return activeOpen
}

export function clearActiveInboxOpen(entry: ActiveInboxOpen): void {
  if (activeOpen === entry) activeOpen = null
}

export function cancelInboxOpenTelemetry(): void {
  const entry = activeOpen
  if (!entry) return
  activeOpen = null
  const cleanup = entry.cleanup
  entry.cleanup = null
  cleanup?.()
  cancelAnalyticsTimer(INBOX_OPEN_TIMER_KEY, entry.token)
}

export function beginInboxOpenTelemetry(
  surface: InboxOpenSurface,
  coldChunk: boolean,
  options?: { pointerDown?: boolean },
): number {
  const target = coldChunk ? "cold_chunk" : "warm"
  if (!options?.pointerDown && activeOpen?.pointerDown && !activeOpen.completing) {
    if (peekAnalyticsTimerToken(INBOX_OPEN_TIMER_KEY) === activeOpen.token) {
      startAnalyticsTimer(INBOX_OPEN_TIMER_KEY, EVENT_NAME, {
        surface,
        target,
        preservePointerDown: true,
      })
      activeOpen.pointerDown = false
      activeOpen.coldChunk = coldChunk
      return activeOpen.token
    }
  }
  if (activeOpen) cancelInboxOpenTelemetry()
  const token = options?.pointerDown
    ? startPointerDownAnalyticsTimer(INBOX_OPEN_TIMER_KEY, EVENT_NAME, { surface, target })
    : startAnalyticsTimer(INBOX_OPEN_TIMER_KEY, EVENT_NAME, { surface, target })
  if (!token) return 0
  const now = analyticsNowMs()
  activeOpen = {
    token,
    startedAt: now,
    coldChunk,
    coldMessages: false,
    worstFrameMs: 0,
    lastFrameAt: now,
    completing: false,
    samplersAttached: false,
    pointerDown: options?.pointerDown,
    cleanup: null,
  }
  return token
}

export function isInboxOpenTelemetryPending(): boolean {
  return activeOpen !== null
}

export function useInboxOpenTelemetryLifecycle(): void {
  useEffect(() => () => {
    cancelInboxOpenTelemetry()
  }, [])
}
