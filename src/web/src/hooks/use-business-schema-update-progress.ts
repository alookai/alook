"use client"

import { useEffect, useState } from "react"

export const BUSINESS_SCHEMA_TIMEOUT_FALLBACK_MS = 25_000
export const BUSINESS_SCHEMA_PROGRESS_INITIAL = 6
export const BUSINESS_SCHEMA_PROGRESS_CAP = 90
export const BUSINESS_SCHEMA_PROGRESS_EDGE_READY_FLOOR = 86
const BUSINESS_SCHEMA_PROGRESS_TAU_MS = 45_000
const PROGRESS_TICK_INTERVAL_MS = 250

export function computeBusinessSchemaUpdateProgress(
  elapsedMs: number,
  ready: boolean,
  edgeReady = false,
): number {
  if (ready) return 100
  const clamped = Math.max(0, elapsedMs)
  const base =
    BUSINESS_SCHEMA_PROGRESS_INITIAL +
    (BUSINESS_SCHEMA_PROGRESS_CAP - BUSINESS_SCHEMA_PROGRESS_INITIAL) *
      (1 - Math.exp(-clamped / BUSINESS_SCHEMA_PROGRESS_TAU_MS))
  return edgeReady ? Math.max(base, BUSINESS_SCHEMA_PROGRESS_EDGE_READY_FLOOR) : base
}

export function useBusinessSchemaUpdateProgress({
  ready = false,
  edgeReady = false,
  paused = false,
  initialElapsedMs = 0,
}: {
  ready?: boolean
  edgeReady?: boolean
  paused?: boolean
  initialElapsedMs?: number
}): {
  elapsedMs: number
  progress: number
  showTimeoutFallback: boolean
} {
  const [liveElapsedMs, setLiveElapsedMs] = useState(0)

  useEffect(() => {
    if (paused || ready) return
    let lastTickAt: number | null = document.visibilityState === "hidden" ? null : Date.now()
    let timer: ReturnType<typeof setInterval> | undefined

    const step = () => {
      if (document.visibilityState === "hidden") {
        lastTickAt = null
        return
      }
      const now = Date.now()
      const delta = lastTickAt === null ? 0 : Math.max(0, now - lastTickAt)
      lastTickAt = now
      if (delta > 0) setLiveElapsedMs((current) => current + delta)
    }

    const start = () => {
      if (timer !== undefined || document.visibilityState === "hidden") return
      lastTickAt = Date.now()
      timer = setInterval(step, PROGRESS_TICK_INTERVAL_MS)
    }

    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      lastTickAt = null
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        step()
        stop()
      } else {
        start()
      }
    }

    document.addEventListener("visibilitychange", onVisibilityChange)
    start()

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange)
      stop()
    }
  }, [paused, ready])

  const elapsedMs = Math.max(0, initialElapsedMs) + liveElapsedMs
  const progress = computeBusinessSchemaUpdateProgress(elapsedMs, ready, edgeReady)
  const showTimeoutFallback = !ready && elapsedMs >= BUSINESS_SCHEMA_TIMEOUT_FALLBACK_MS

  return { elapsedMs, progress, showTimeoutFallback }
}
