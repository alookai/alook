"use client"

import { useEffect } from "react"

export function useSlowInteractionTelemetry(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    let active = true
    let detach: (() => void) | null = null
    void import("@/lib/perf/slow-interaction-telemetry")
      .then((mod) => {
        if (!active) return
        detach = mod.attachSlowInteractionTelemetry()
      })
      .catch(() => {})
    return () => {
      active = false
      detach?.()
    }
  }, [enabled])
}
