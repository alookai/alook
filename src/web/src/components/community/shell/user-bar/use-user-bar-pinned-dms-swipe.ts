"use client"

import {
  useCallback,
  useRef,
  type MouseEvent,
  type PointerEvent,
} from "react"
import type { UserBarPinnedDmSnapState } from "./use-shell-pinned-dms-controller"

const BASE_SWIPE_EXPAND_PX = 16
const BASE_SWIPE_COLLAPSE_PX = 18
const BASE_SWIPE_VERTICAL_RATIO = 1.25
const BASE_SWIPE_CLICK_SUPPRESS_MS = 400
const BASE_SWIPE_HELD_MAX_MS = 4000

type BaseSwipeState =
  | { phase: "tracking"; pointerId: number; startX: number; startY: number }
  | { phase: "triggered"; pointerId: number; triggeredAt: number }

export function resolveUserBarPinnedDmsSwipeTarget({
  dx,
  dy,
  snapState,
}: {
  dx: number
  dy: number
  snapState: UserBarPinnedDmSnapState
}): UserBarPinnedDmSnapState | null {
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)
  if (absY <= absX * BASE_SWIPE_VERTICAL_RATIO) return null
  if (snapState === "collapsed" && dy <= -BASE_SWIPE_EXPAND_PX) {
    return "expanded"
  }
  if (snapState === "expanded" && dy >= BASE_SWIPE_COLLAPSE_PX) {
    return "collapsed"
  }
  return null
}

export function useUserBarPinnedDmsSwipe({
  enabled,
  snapState,
  onSnapStateChange,
}: {
  enabled: boolean
  snapState: UserBarPinnedDmSnapState | undefined
  onSnapStateChange: ((next: UserBarPinnedDmSnapState) => void) | undefined
}) {
  const swipeStateRef = useRef<BaseSwipeState | null>(null)
  const suppressClickUntilRef = useRef(0)

  const onPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.isPrimary === false) {
      if (swipeStateRef.current?.phase === "tracking") {
        swipeStateRef.current = null
      }
      return
    }
    swipeStateRef.current = null
    suppressClickUntilRef.current = 0
    if (!enabled || !snapState || !onSnapStateChange) return
    if (event.pointerType !== "touch") return
    swipeStateRef.current = {
      phase: "tracking",
      pointerId: event.pointerId ?? 0,
      startX: event.clientX,
      startY: event.clientY,
    }
  }, [enabled, onSnapStateChange, snapState])

  const onPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const state = swipeStateRef.current
    if (!state || state.phase !== "tracking") return
    const pointerId = event.pointerId ?? 0
    if (state.pointerId !== pointerId) return
    if (!enabled || !snapState || !onSnapStateChange) {
      swipeStateRef.current = null
      return
    }
    const next = resolveUserBarPinnedDmsSwipeTarget({
      dx: event.clientX - state.startX,
      dy: event.clientY - state.startY,
      snapState,
    })
    if (!next) return
    const now = Date.now()
    swipeStateRef.current = { phase: "triggered", pointerId, triggeredAt: now }
    suppressClickUntilRef.current = now + BASE_SWIPE_CLICK_SUPPRESS_MS
    onSnapStateChange(next)
  }, [enabled, onSnapStateChange, snapState])

  const onPointerUp = useCallback((event: PointerEvent<HTMLElement>) => {
    const state = swipeStateRef.current
    if (!state) return
    const pointerId = event.pointerId ?? 0
    if (state.pointerId !== pointerId) return
    swipeStateRef.current = null
    if (state.phase === "triggered") {
      suppressClickUntilRef.current = Date.now() + BASE_SWIPE_CLICK_SUPPRESS_MS
      return
    }
    if (!enabled || !snapState || !onSnapStateChange) return
    const next = resolveUserBarPinnedDmsSwipeTarget({
      dx: event.clientX - state.startX,
      dy: event.clientY - state.startY,
      snapState,
    })
    if (!next) return
    suppressClickUntilRef.current = Date.now() + BASE_SWIPE_CLICK_SUPPRESS_MS
    onSnapStateChange(next)
  }, [enabled, onSnapStateChange, snapState])

  const onPointerCancel = useCallback((event: PointerEvent<HTMLElement>) => {
    const state = swipeStateRef.current
    if (!state) return
    const pointerId = event.pointerId ?? 0
    if (state.pointerId !== pointerId) return
    swipeStateRef.current = null
    if (state.phase === "triggered") {
      suppressClickUntilRef.current = Date.now() + BASE_SWIPE_CLICK_SUPPRESS_MS
    }
  }, [])

  const onClickCapture = useCallback((event: MouseEvent<HTMLElement>) => {
    const now = Date.now()
    const state = swipeStateRef.current
    const heldTrigger = state?.phase === "triggered" && now - state.triggeredAt <= BASE_SWIPE_HELD_MAX_MS
    const withinWindow = suppressClickUntilRef.current > 0 && now <= suppressClickUntilRef.current
    if (!heldTrigger && !withinWindow) {
      if (state?.phase === "triggered") swipeStateRef.current = null
      suppressClickUntilRef.current = 0
      return
    }
    swipeStateRef.current = null
    suppressClickUntilRef.current = 0
    event.preventDefault()
    event.stopPropagation()
  }, [])

  const onKeyDownCapture = useCallback(() => {
    swipeStateRef.current = null
    suppressClickUntilRef.current = 0
  }, [])

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onClickCapture,
    onKeyDownCapture,
  }
}
