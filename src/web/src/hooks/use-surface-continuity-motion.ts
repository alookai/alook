"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { FLIGHT_EASE } from "@/lib/motion/lightbox-flight"

function isReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

type TrackedAnimation = {
  animation: Animation
  detach: () => void
}

function detachAndCancel(slot: RefObject<TrackedAnimation | null>) {
  const current = slot.current
  if (!current) return
  slot.current = null
  current.detach()
  current.animation.cancel()
}

function trackAnimation(
  slot: RefObject<TrackedAnimation | null>,
  animation: Animation,
  element?: HTMLElement,
  willChange?: string,
) {
  detachAndCancel(slot)
  const previousWillChange = element && willChange ? element.style.willChange : undefined
  if (element && willChange) {
    element.style.willChange = willChange
  }
  const detach = () => {
    animation.removeEventListener?.("finish", onDone)
    animation.removeEventListener?.("cancel", onDone)
    if (element && willChange) {
      element.style.willChange = previousWillChange ?? ""
    }
  }
  const onDone = () => {
    detach()
    if (slot.current?.animation === animation) {
      slot.current = null
    }
  }
  slot.current = { animation, detach }
  animation.addEventListener?.("finish", onDone, { once: true })
  animation.addEventListener?.("cancel", onDone, { once: true })
}

/**
 * Non-blocking GPU-only continuity settle when switching primary navigation
 * surfaces (Server/Home sidebar or desktop Channel/DM main pane).
 * Never reads layout geometry, never delays clicks, and interrupts cleanly.
 */
export function useSurfaceContinuityMotion({
  ref,
  surfaceKey,
  orderIndex,
  offsetPx = 10,
  durationMs = 200,
  startOpacity = 0.4,
  enabled = true,
}: {
  ref: RefObject<HTMLElement | null>
  surfaceKey: string
  orderIndex?: number
  offsetPx?: number
  durationMs?: number
  startOpacity?: number
  enabled?: boolean
}) {
  const prevRef = useRef<{ key: string; orderIndex?: number } | null>(null)
  const activeAnimationRef = useRef<TrackedAnimation | null>(null)

  useLayoutEffect(() => {
    if (!enabled) {
      detachAndCancel(activeAnimationRef)
      return
    }
    const element = ref.current
    if (!element) return
    const prev = prevRef.current
    prevRef.current = { key: surfaceKey, orderIndex }
    if (prev === null || prev.key === surfaceKey) return
    if (typeof element.animate !== "function") return

    const direction: 1 | -1 =
      orderIndex !== undefined && prev.orderIndex !== undefined && orderIndex < prev.orderIndex
        ? -1
        : 1

    const reduced = isReducedMotion()
    const animation = reduced
      ? element.animate(
          [{ opacity: 0.9 }, { opacity: 1 }],
          { duration: 120, easing: "ease-out" },
        )
      : element.animate(
          [
            { opacity: startOpacity, transform: `translate3d(0, ${direction * offsetPx}px, 0)` },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ],
          { duration: durationMs, easing: FLIGHT_EASE },
        )
    trackAnimation(activeAnimationRef, animation, element, reduced ? "opacity" : "transform, opacity")
  }, [durationMs, enabled, offsetPx, orderIndex, ref, startOpacity, surfaceKey])

  useEffect(() => () => {
    detachAndCancel(activeAnimationRef)
  }, [])
}

/**
 * GPU-only slide/opacity reveal for a split panel when a user explicitly opens
 * it (settled `open: false -> true`). Suppressed on initial mount or restore so
 * page loads and server switches never replay entrance motion.
 */
export function useSplitPanelRevealMotion({
  ref,
  open,
  settled,
  scopeKey,
  enabled = true,
  offsetX = 16,
  durationMs = 200,
  startOpacity = 0.6,
}: {
  ref: RefObject<HTMLElement | null>
  open: boolean
  settled: boolean
  scopeKey?: string
  enabled?: boolean
  offsetX?: number
  durationMs?: number
  startOpacity?: number
}) {
  const prevSettledRef = useRef<{ open: boolean; scopeKey?: string } | null>(null)
  const activeAnimationRef = useRef<TrackedAnimation | null>(null)

  useEffect(() => {
    if (!settled) return
    const prev = prevSettledRef.current
    prevSettledRef.current = { open, scopeKey }
    if (!enabled || prev === null || prev.scopeKey !== scopeKey || prev.open !== false || !open) return
    const element = ref.current
    if (!element || typeof element.animate !== "function") return

    const reduced = isReducedMotion()
    const animation = reduced
      ? element.animate(
          [{ opacity: 0.9 }, { opacity: 1 }],
          { duration: 120, easing: "ease-out" },
        )
      : element.animate(
          [
            { opacity: startOpacity, transform: `translate3d(${offsetX}px, 0, 0)` },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ],
          { duration: durationMs, easing: "cubic-bezier(0.32, 0.72, 0, 1)" },
        )
    trackAnimation(activeAnimationRef, animation, element, reduced ? "opacity" : "transform, opacity")
  }, [durationMs, enabled, offsetX, open, ref, scopeKey, settled, startOpacity])

  useEffect(() => () => {
    detachAndCancel(activeAnimationRef)
  }, [])
}

/**
 * Trigger a one-shot GPU-only expand reveal on a DOM node (respects reduced motion).
 */
export function animateExpandReveal(
  element: HTMLElement | null,
  {
    offsetY = -4,
    durationMs = 180,
    easing = "cubic-bezier(0.2, 0, 0, 1)",
  }: { offsetY?: number; durationMs?: number; easing?: string } = {},
): Animation | null {
  if (!element || typeof element.animate !== "function") return null
  const reduced = isReducedMotion()
  return reduced
    ? element.animate(
        [{ opacity: 0.85 }, { opacity: 1 }],
        { duration: 100, easing: "ease-out" },
      )
    : element.animate(
        [
          { opacity: 0.25, transform: `translate3d(0, ${offsetY}px, 0)` },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        { duration: durationMs, easing },
      )
}

/**
 * GPU-only reveal when an expandable section opens (`open: false -> true`).
 * Suppressed on initial mount so already-expanded sections never replay.
 */
export function useExpandRevealMotion({
  ref,
  open,
  enabled = true,
  offsetY = -4,
  durationMs = 180,
  easing = "cubic-bezier(0.2, 0, 0, 1)",
}: {
  ref: RefObject<HTMLElement | null>
  open: boolean
  enabled?: boolean
  offsetY?: number
  durationMs?: number
  easing?: string
}) {
  const prevOpenRef = useRef<boolean | null>(null)
  const activeAnimationRef = useRef<TrackedAnimation | null>(null)

  useLayoutEffect(() => {
    const prev = prevOpenRef.current
    prevOpenRef.current = open
    if (!enabled || !open) {
      detachAndCancel(activeAnimationRef)
      return
    }
    if (prev !== false) return

    const element = ref.current
    const animation = animateExpandReveal(element, { offsetY, durationMs, easing })
    if (!animation) return
    trackAnimation(activeAnimationRef, animation, element ?? undefined, isReducedMotion() ? "opacity" : "transform, opacity")
  }, [durationMs, easing, enabled, offsetY, open, ref])

  useEffect(() => () => {
    detachAndCancel(activeAnimationRef)
  }, [])
}

/**
 * Tracks a single just-expanded scope key for a bounded reveal window
 * (e.g. virtualized sidebar folder expansion). Clears automatically after
 * `windowMs`, on scroll of `scrollElementRef`, on manual clear, or on unmount
 * so virtualized rows scrolling into view never replay entrance motion.
 */
export function useTransientRevealScope({
  scrollElementRef,
  windowMs = 280,
}: {
  scrollElementRef: RefObject<HTMLElement | null>
  windowMs?: number
}) {
  const [revealState, setRevealState] = useState<{ key: string; seq: number } | null>(null)

  const triggerReveal = useCallback((key: string) => {
    setRevealState((current) => ({ key, seq: (current?.seq ?? 0) + 1 }))
  }, [])

  const clearReveal = useCallback((key?: string) => {
    setRevealState((current) => {
      if (current === null) return null
      if (key !== undefined && current.key !== key) return current
      return null
    })
  }, [])

  useEffect(() => {
    if (revealState === null) return
    const clear = () => setRevealState(null)
    const timer = window.setTimeout(clear, windowMs)
    const scrollEl = scrollElementRef.current
    scrollEl?.addEventListener("scroll", clear, { passive: true })
    return () => {
      window.clearTimeout(timer)
      scrollEl?.removeEventListener("scroll", clear)
    }
  }, [revealState, scrollElementRef, windowMs])

  return {
    revealingKey: revealState?.key ?? null,
    triggerReveal,
    clearReveal,
  }
}

/**
 * Pure opacity fade when a surface actually transitions from skeleton to loaded
 * content (`loading: true -> false`). Zero-CLS and skipped on instant cached loads.
 */
export function useSkeletonRevealMotion({
  ref,
  loading,
  enabled = true,
  durationMs = 160,
}: {
  ref: RefObject<HTMLElement | null>
  loading: boolean
  enabled?: boolean
  durationMs?: number
}) {
  const hadSkeletonRef = useRef(loading)
  const activeAnimationRef = useRef<TrackedAnimation | null>(null)

  useEffect(() => {
    if (loading) {
      hadSkeletonRef.current = true
      return
    }
    if (!enabled || !hadSkeletonRef.current) return
    hadSkeletonRef.current = false
    const element = ref.current
    if (!element || typeof element.animate !== "function") return

    const reduced = isReducedMotion()
    const animation = element.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: reduced ? 100 : durationMs, easing: "ease-out" },
    )
    trackAnimation(activeAnimationRef, animation, element, "opacity")
  }, [durationMs, enabled, loading, ref])

  useEffect(() => () => {
    detachAndCancel(activeAnimationRef)
  }, [])
}

/**
 * Retains a closing composer context tray snapshot (reply bar / pending
 * attachments) inside a non-layout GPU exit overlay while it tucks smoothly
 * behind the composer pill via WAAPI (`transform` + `opacity` only).
 * Skipped in non-WAAPI runtimes (JSDOM) and cancelled immediately if the tray
 * reopens or unmounts.
 */
export function useComposerTrayExit<T>({
  active,
  snapshotKey,
  snapshot,
  scopeKey,
  durationMs = 140,
}: {
  active: boolean
  snapshotKey: string
  snapshot: T | null
  scopeKey?: string
  durationMs?: number
}): {
  exiting: T | null
  exitingRef: RefObject<HTMLDivElement | null>
} {
  const [trayState, setTrayState] = useState<{
    scopeKey: string | undefined
    active: boolean
    key: string
    lastSnapshot: T | null
    exiting: T | null
  }>({
    scopeKey,
    active,
    key: snapshotKey,
    lastSnapshot: active ? snapshot : null,
    exiting: null,
  })
  const exitingRef = useRef<HTMLDivElement | null>(null)
  const activeAnimationRef = useRef<TrackedAnimation | null>(null)

  if (trayState.scopeKey !== scopeKey) {
    setTrayState({
      scopeKey,
      active,
      key: snapshotKey,
      lastSnapshot: active ? snapshot : null,
      exiting: null,
    })
  } else if (trayState.active !== active || (active && trayState.key !== snapshotKey)) {
    const canAnimate = typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.animate === "function"
    setTrayState({
      scopeKey,
      active,
      key: snapshotKey,
      lastSnapshot: active ? snapshot : null,
      exiting: !active && trayState.active && canAnimate ? trayState.lastSnapshot : null,
    })
  }

  const exiting = active || trayState.scopeKey !== scopeKey ? null : trayState.exiting

  useLayoutEffect(() => {
    if (active || !exiting) {
      detachAndCancel(activeAnimationRef)
      return
    }
    const element = exitingRef.current
    if (!element || typeof element.animate !== "function") return
    const reduced = isReducedMotion()
    const animation = reduced
      ? element.animate(
          [{ opacity: 1 }, { opacity: 0 }],
          { duration: 110, easing: "ease-out", fill: "forwards" },
        )
      : element.animate(
          [
            { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
            { opacity: 0, transform: "translate3d(0, 10px, 0) scale(0.985)" },
          ],
          { duration: durationMs, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" },
        )
    trackAnimation(activeAnimationRef, animation, element, reduced ? "opacity" : "transform, opacity")
    const onDone = () => {
      animation.removeEventListener?.("finish", onDone)
      animation.removeEventListener?.("cancel", onDone)
      setTrayState((current) => (current.exiting === exiting ? { ...current, exiting: null } : current))
    }
    animation.addEventListener?.("finish", onDone, { once: true })
    animation.addEventListener?.("cancel", onDone, { once: true })
    return () => {
      animation.removeEventListener?.("finish", onDone)
      animation.removeEventListener?.("cancel", onDone)
    }
  }, [active, durationMs, exiting])

  useEffect(() => () => {
    detachAndCancel(activeAnimationRef)
  }, [])

  return {
    exiting,
    exitingRef,
  }
}
