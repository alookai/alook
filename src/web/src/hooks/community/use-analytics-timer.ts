"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import type { AnalyticsEventOutcome } from "@alook/shared/analytics"
import {
  analyticsNowMs,
  cancelAnalyticsTimer,
  finishAnalyticsTimer,
  isAnalyticsTimerFetchReady,
  markAnalyticsTimerPhase,
  peekAnalyticsTimerToken,
  trackAnalyticsEvent,
} from "@/lib/analytics-foundation"
import {
  getAnalyticsTimerFetchReadyVersion,
  subscribeAnalyticsTimerFetchReady,
} from "@/lib/analytics-timer-signals"

export function useAnalyticsOpenTimer(
  key: string,
  open: boolean,
  enabled = true,
  matchId?: string,
): void {
  const active = useRef<{ open: boolean; matchId?: string }>({ open: false })
  useLayoutEffect(() => {
    if (!enabled) {
      if (active.current.open) cancelAnalyticsTimer(key, undefined, active.current.matchId)
      active.current = { open: false }
      return
    }
    if (
      active.current.open
      && (!open || (matchId !== undefined && active.current.matchId !== matchId))
    ) {
      cancelAnalyticsTimer(key, undefined, active.current.matchId)
    }
    active.current = { open, matchId: open ? matchId : undefined }
  }, [enabled, key, matchId, open])
  useLayoutEffect(() => () => {
    if (enabled && active.current.open) {
      cancelAnalyticsTimer(key, undefined, active.current.matchId)
    }
  }, [enabled, key])
}

export function useFinishAnalyticsTimerOnPaint(
  key: string,
  ready: boolean,
  depKey?: string,
  options?: {
    outcome?: AnalyticsEventOutcome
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

export function useFinishFetchReadyAnalyticsTimer(
  key: string,
  matchId: string | null | undefined,
  enabled = true,
): void {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      (enabled && matchId ? subscribeAnalyticsTimerFetchReady(key, onStoreChange) : () => {}),
    [enabled, key, matchId],
  )
  useSyncExternalStore(
    subscribe,
    () => (enabled && matchId ? getAnalyticsTimerFetchReadyVersion(key) : 0),
    () => 0,
  )
  const readyToken = enabled && matchId && isAnalyticsTimerFetchReady(key, matchId)
    ? peekAnalyticsTimerToken(key, matchId)
    : 0
  const claimedTokenRef = useRef(0)

  useLayoutEffect(() => {
    if (!enabled || !matchId || !readyToken) return
    const paintStartAt = analyticsNowMs()
    const claimed = finishAnalyticsTimer(key, {
      matchId,
      afterPaint: true,
      paintStartAt,
    })
    if (claimed) claimedTokenRef.current = readyToken
  }, [enabled, key, matchId, readyToken])

  useLayoutEffect(() => () => {
    if (claimedTokenRef.current) {
      cancelAnalyticsTimer(key, claimedTokenRef.current)
      claimedTokenRef.current = 0
    }
  }, [enabled, key, matchId])
}

export function useTrackPaywallHit(open: boolean, surface: "bot_limit" | "machine_limit"): void {
  const prev = useRef(false)
  useEffect(() => { if (open && !prev.current) trackAnalyticsEvent({ kind: "interaction", name: "paywall.hit", surface, target: "limit_dialog" }); prev.current = open }, [open, surface])
}
export const trackPaywallUpgradeClick = (surface: "bot_limit" | "machine_limit") => trackAnalyticsEvent({ kind: "interaction", name: "paywall.upgrade_click", surface, target: "view_plan" })
