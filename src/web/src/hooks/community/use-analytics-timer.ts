"use client"

import { useEffect, useRef } from "react"
import { finishAnalyticsTimer, trackAnalyticsEvent } from "@/lib/analytics-foundation"

export function useFinishAnalyticsTimerOnPaint(key: string, ready: boolean, depKey?: string, options?: { outcome?: "ok" | "error"; errorCode?: string; matchId?: string }): void {
  const outcome = options?.outcome, errorCode = options?.errorCode, matchId = options?.matchId
  useEffect(() => {
    if (!ready) return
    const finish = () => { finishAnalyticsTimer(key, outcome || errorCode || matchId ? { outcome, errorCode, matchId } : undefined) }
    try {
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") { finish(); return }
      const id = window.requestAnimationFrame(finish)
      return () => { try { window.cancelAnimationFrame(id) } catch {} }
    } catch { finish() }
  }, [key, ready, depKey, outcome, errorCode, matchId])
}
export function useTrackPaywallHit(open: boolean, surface: "bot_limit" | "machine_limit"): void {
  const prev = useRef(false)
  useEffect(() => { if (open && !prev.current) trackAnalyticsEvent({ kind: "interaction", name: "paywall.hit", surface, target: "limit_dialog" }); prev.current = open }, [open, surface])
}
export const trackPaywallUpgradeClick = (surface: "bot_limit" | "machine_limit") => trackAnalyticsEvent({ kind: "interaction", name: "paywall.upgrade_click", surface, target: "view_plan" })
