"use client"

import { useEffect, useLayoutEffect, useRef } from "react"
import {
  analyticsNowMs,
  cancelAnalyticsTimer,
  finishAnalyticsTimer,
  markAnalyticsTimerPhase,
  schedulePostPaintDoubleRaf,
  startAnalyticsTimer,
  trackAnalyticsEvent,
  type AnalyticsTimerMeta,
} from "@/lib/analytics-foundation"

export function useAnalyticsOpenTimer(
  key: string,
  open: boolean,
  meta?: AnalyticsTimerMeta,
  enabled = true,
): void {
  const prev = useRef(false)
  const surface = meta?.surface
  const target = meta?.target
  useLayoutEffect(() => {
    if (!enabled) {
      if (prev.current) cancelAnalyticsTimer(key)
      prev.current = false
      return
    }
    if (open && !prev.current) {
      startAnalyticsTimer(key, key, { surface, target, preserveIfPending: true })
    } else if (!open && prev.current) {
      cancelAnalyticsTimer(key)
    }
    prev.current = open
  }, [enabled, key, open, surface, target])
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

  useEffect(() => {
    if (chunkReady) markAnalyticsTimerPhase(key, "chunk_ready", matchId)
  }, [chunkReady, key, matchId, depKey])

  useEffect(() => {
    if (waiting) markAnalyticsTimerPhase(key, "fetch_start", matchId)
  }, [waiting, key, matchId, depKey])

  useEffect(() => {
    if (!ready) return
    markAnalyticsTimerPhase(key, "fetch_ready", matchId)
    const paintStartAt = analyticsNowMs()
    const finish = (worstFrameMs?: number) => {
      finishAnalyticsTimer(key, {
        ...(outcome ? { outcome } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(matchId ? { matchId } : {}),
        paintStartAt,
        ...(worstFrameMs !== undefined ? { value: worstFrameMs } : {}),
      })
    }
    try {
      return schedulePostPaintDoubleRaf(({ worstFrameMs }) => {
        finish(worstFrameMs)
      }, paintStartAt)
    } catch {
      finish()
    }
  }, [key, ready, depKey, outcome, errorCode, matchId])
}
export function useTrackPaywallHit(open: boolean, surface: "bot_limit" | "machine_limit"): void {
  const prev = useRef(false)
  useEffect(() => { if (open && !prev.current) trackAnalyticsEvent({ kind: "interaction", name: "paywall.hit", surface, target: "limit_dialog" }); prev.current = open }, [open, surface])
}
export const trackPaywallUpgradeClick = (surface: "bot_limit" | "machine_limit") => trackAnalyticsEvent({ kind: "interaction", name: "paywall.upgrade_click", surface, target: "view_plan" })
