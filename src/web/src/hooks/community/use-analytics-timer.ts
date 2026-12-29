"use client"

import { useEffect, useLayoutEffect, useRef } from "react"
import {
  analyticsNowMs,
  cancelAnalyticsTimer,
  finishAnalyticsTimer,
  markAnalyticsTimerPhase,
  peekAnalyticsTimerToken,
  startAnalyticsTimer,
  trackAnalyticsEvent,
  type AnalyticsTimerMeta,
} from "@/lib/analytics-foundation"

export function useStartAnalyticsTimerOnce(
  enabled: boolean,
  key: string,
  name: string,
  meta: AnalyticsTimerMeta,
): void {
  const startedRef = useRef(false)
  const { surface, target, entrySource, matchId } = meta
  useLayoutEffect(() => {
    if (!enabled || startedRef.current) return
    startedRef.current = true
    if (!peekAnalyticsTimerToken(key, matchId)) {
      startAnalyticsTimer(key, name, { surface, target, entrySource, matchId })
    }
  }, [enabled, entrySource, key, matchId, name, surface, target])
}

export function useAnalyticsOpenTimer(key: string, open: boolean, enabled = true): void {
  const prev = useRef(false)
  useLayoutEffect(() => {
    if (!enabled) {
      if (prev.current) cancelAnalyticsTimer(key)
      prev.current = false
      return
    }
    if (!open && prev.current) cancelAnalyticsTimer(key)
    prev.current = open
  }, [enabled, key, open])
  useLayoutEffect(() => () => {
    if (enabled) cancelAnalyticsTimer(key)
  }, [enabled, key])
}

export function useFinishAnalyticsTimerOnPaint(
  key: string,
  ready: boolean,
  depKey?: string,
  options?: {
    outcome?: "ok" | "error"
    errorCode?: string
    matchId?: string
    waiting?: boolean
    chunkReady?: boolean
  },
): void {
  const outcome = options?.outcome
  const errorCode = options?.errorCode
  const matchId = options?.matchId
  const waiting = options?.waiting ?? false
  const chunkReady = options?.chunkReady ?? false

  // Stamp phase readiness at render entry (before subtree render & DOM commit)
  // so React render/commit cost is attributed to ui_paint rather than chunk/fetch.
  if (chunkReady) markAnalyticsTimerPhase(key, "chunk_ready", matchId)
  if (waiting) markAnalyticsTimerPhase(key, "fetch_start", matchId)
  if (ready) markAnalyticsTimerPhase(key, "fetch_ready", matchId)

  useLayoutEffect(() => {
    if (!ready) return
    const token = peekAnalyticsTimerToken(key, matchId)
    if (!token) return
    const paintStartAt = analyticsNowMs()
    const claimed = finishAnalyticsTimer(key, {
      ...(outcome ? { outcome } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(matchId ? { matchId } : {}),
      afterPaint: true,
      paintStartAt,
    })
    if (!claimed) return
    return () => cancelAnalyticsTimer(key, token)
  }, [key, ready, depKey, outcome, errorCode, matchId])
}
export function useTrackPaywallHit(open: boolean, surface: "bot_limit" | "machine_limit"): void {
  const prev = useRef(false)
  useEffect(() => { if (open && !prev.current) trackAnalyticsEvent({ kind: "interaction", name: "paywall.hit", surface, target: "limit_dialog" }); prev.current = open }, [open, surface])
}
export const trackPaywallUpgradeClick = (surface: "bot_limit" | "machine_limit") => trackAnalyticsEvent({ kind: "interaction", name: "paywall.upgrade_click", surface, target: "view_plan" })
