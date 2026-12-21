"use client"

import { useEffect, useRef } from "react"
import { finishAnalyticsTimer, trackAnalyticsEvent } from "@/lib/analytics-foundation"

export function useFinishAnalyticsTimerOnPaint(key: string, ready: boolean, depKey?: string): void {
  useEffect(() => {
    if (!ready) return
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") { finishAnalyticsTimer(key); return }
    const id = window.requestAnimationFrame(() => { finishAnalyticsTimer(key) })
    return () => window.cancelAnimationFrame(id)
  }, [key, ready, depKey])
}

export function useTrackPaywallHit(open: boolean, surface: "bot_limit" | "machine_limit"): void {
  const prev = useRef(false)
  useEffect(() => {
    if (open && !prev.current) trackAnalyticsEvent({ kind: "interaction", name: "paywall.hit", surface, target: "limit_dialog" })
    prev.current = open
  }, [open, surface])
}

export const trackPaywallUpgradeClick = (surface: "bot_limit" | "machine_limit") =>
  trackAnalyticsEvent({ kind: "interaction", name: "paywall.upgrade_click", surface, target: "view_plan" })
