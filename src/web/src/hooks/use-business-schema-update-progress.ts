"use client"

import { useEffect, useRef, useState } from "react"
import { businessSchemaLifecycle } from "@/lib/business-schema-lifecycle"
import { reportClientError } from "@/lib/client-errors"
import { readUpdateAttemptRecord } from "@/lib/service-worker/business-upgrade"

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
  budgetExhausted = false,
  paused = false,
  initialElapsedMs = 0,
}: {
  ready?: boolean
  edgeReady?: boolean
  budgetExhausted?: boolean
  paused?: boolean
  initialElapsedMs?: number
}): {
  elapsedMs: number
  progress: number
  showTimeoutFallback: boolean
} {
  const [liveElapsedMs, setLiveElapsedMs] = useState(0)
  const liveElapsedRef = useRef(0)
  const timeoutReportedRef = useRef(false)
  const baseElapsedMs = Math.max(0, initialElapsedMs)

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
      if (delta > 0) {
        liveElapsedRef.current += delta
        setLiveElapsedMs(liveElapsedRef.current)
        if (
          !timeoutReportedRef.current
          && !budgetExhausted
          && baseElapsedMs + liveElapsedRef.current >= BUSINESS_SCHEMA_TIMEOUT_FALLBACK_MS
        ) {
          timeoutReportedRef.current = true
          const lifecycle = businessSchemaLifecycle.get()
          const attemptRecord = typeof window !== "undefined" && window.location?.href
            ? readUpdateAttemptRecord(window.location.href)
            : null
          const recoveryAttempt = attemptRecord
            ? Math.min(999, Math.max(0, Math.max(attemptRecord.attempts, attemptRecord.totalAttempts)))
            : 0
          reportClientError("Business schema update updating_timeout", {
            kind: "sw_update_failed",
            boundary: "business_schema_update_overlay",
            code: "updating_timeout",
            noStack: true,
            state: {
              elapsedMs: Math.max(0, Math.round(baseElapsedMs + liveElapsedRef.current)),
              stallStage: "updating_timeout",
              expectedSchemaVersion: lifecycle.expectedVersion,
              recoveryAttempt,
              ...(lifecycle.availableBuildId ? { availableBuildId: lifecycle.availableBuildId } : {}),
            },
            force: true,
          })
        }
      }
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
  }, [baseElapsedMs, budgetExhausted, paused, ready])

  const elapsedMs = baseElapsedMs + liveElapsedMs
  const progress = computeBusinessSchemaUpdateProgress(elapsedMs, ready, edgeReady)
  const showTimeoutFallback = !ready && elapsedMs >= BUSINESS_SCHEMA_TIMEOUT_FALLBACK_MS

  return { elapsedMs, progress, showTimeoutFallback }
}
