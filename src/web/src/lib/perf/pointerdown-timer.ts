"use client"

import type { PointerEvent as ReactPointerEvent } from "react"
import {
  cancelPointerDownAnalyticsTimer,
  startAnalyticsTimer,
  type AnalyticsTimerMeta,
} from "@/lib/analytics-foundation"

const POINTERDOWN_CLICK_FALLBACK_MS = 80

export function isPrimaryUnmodifiedPointerDown(
  event: Pick<
    ReactPointerEvent,
    "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented"
  >,
): boolean {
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
    window.removeEventListener("pointercancel", cancelNow, true)
    window.removeEventListener("dragstart", cancelNow, true)
    window.removeEventListener("pointerup", scheduleFallbackCancel, true)
    if (cleanupTimer !== null) {
      clearTimeout(cleanupTimer)
      cleanupTimer = null
    }
  }
  const cancelNow = () => {
    detach()
    cancelPointerDownAnalyticsTimer(key, token)
  }
  const scheduleFallbackCancel = () => {
    window.removeEventListener("pointerup", scheduleFallbackCancel, true)
    cleanupTimer = setTimeout(() => {
      cleanupTimer = null
      cancelNow()
    }, POINTERDOWN_CLICK_FALLBACK_MS)
  }
  window.addEventListener("pointercancel", cancelNow, true)
  window.addEventListener("dragstart", cancelNow, true)
  window.addEventListener("pointerup", scheduleFallbackCancel, true)
  return token
}
