"use client"

import { useEffect } from "react"
import {
  analyticsNowMs,
  cancelAnalyticsTimer,
  startAnalyticsTimer,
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

export function beginInboxOpenTelemetry(surface: InboxOpenSurface, coldChunk: boolean): number {
  if (activeOpen) cancelInboxOpenTelemetry()
  const token = startAnalyticsTimer(INBOX_OPEN_TIMER_KEY, EVENT_NAME, {
    surface,
    target: coldChunk ? "cold_chunk" : "warm",
  })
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
