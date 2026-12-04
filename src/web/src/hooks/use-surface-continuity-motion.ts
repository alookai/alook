"use client"

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react"
import { FLIGHT_EASE } from "@/lib/motion/lightbox-flight"

function isReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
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
  offsetPx = 6,
  durationMs = 180,
  startOpacity = 0.78,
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
  const activeAnimationRef = useRef<Animation | null>(null)

  useLayoutEffect(() => {
    const prev = prevRef.current
    prevRef.current = { key: surfaceKey, orderIndex }
    if (!enabled || prev === null || prev.key === surfaceKey) return
    const element = ref.current
    if (!element || typeof element.animate !== "function") return

    const direction: 1 | -1 =
      orderIndex !== undefined && prev.orderIndex !== undefined && orderIndex < prev.orderIndex
        ? -1
        : 1

    activeAnimationRef.current?.cancel()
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
    activeAnimationRef.current = animation
    const clear = () => {
      if (activeAnimationRef.current === animation) {
        activeAnimationRef.current = null
      }
    }
    animation.addEventListener?.("finish", clear, { once: true })
    animation.addEventListener?.("cancel", clear, { once: true })
  }, [durationMs, enabled, offsetPx, orderIndex, ref, startOpacity, surfaceKey])

  useEffect(() => () => {
    activeAnimationRef.current?.cancel()
    activeAnimationRef.current = null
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
  const activeAnimationRef = useRef<Animation | null>(null)

  useLayoutEffect(() => {
    if (!settled) return
    const prev = prevSettledRef.current
    prevSettledRef.current = { open, scopeKey }
    if (!enabled || prev === null || prev.scopeKey !== scopeKey || prev.open !== false || !open) return
    const element = ref.current
    if (!element || typeof element.animate !== "function") return

    activeAnimationRef.current?.cancel()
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
    activeAnimationRef.current = animation
    const clear = () => {
      if (activeAnimationRef.current === animation) {
        activeAnimationRef.current = null
      }
    }
    animation.addEventListener?.("finish", clear, { once: true })
    animation.addEventListener?.("cancel", clear, { once: true })
  }, [durationMs, enabled, offsetX, open, ref, scopeKey, settled, startOpacity])

  useEffect(() => () => {
    activeAnimationRef.current?.cancel()
    activeAnimationRef.current = null
  }, [])
}

/**
 * Trigger a one-shot GPU-only expand reveal on a DOM node (respects reduced motion).
 */
export function animateExpandReveal(
  element: HTMLElement | null,
  { offsetY = -4, durationMs = 180 }: { offsetY?: number; durationMs?: number } = {},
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
        { duration: durationMs, easing: "cubic-bezier(0.2, 0, 0, 1)" },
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
}: {
  ref: RefObject<HTMLElement | null>
  open: boolean
  enabled?: boolean
  offsetY?: number
  durationMs?: number
}) {
  const prevOpenRef = useRef<boolean | null>(null)
  const activeAnimationRef = useRef<Animation | null>(null)

  useLayoutEffect(() => {
    const prev = prevOpenRef.current
    prevOpenRef.current = open
    if (!enabled || prev !== false || !open) return

    activeAnimationRef.current?.cancel()
    const animation = animateExpandReveal(ref.current, { offsetY, durationMs })
    if (!animation) return
    activeAnimationRef.current = animation
    const clear = () => {
      if (activeAnimationRef.current === animation) {
        activeAnimationRef.current = null
      }
    }
    animation.addEventListener?.("finish", clear, { once: true })
    animation.addEventListener?.("cancel", clear, { once: true })
  }, [durationMs, enabled, offsetY, open, ref])

  useEffect(() => () => {
    activeAnimationRef.current?.cancel()
    activeAnimationRef.current = null
  }, [])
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
  const activeAnimationRef = useRef<Animation | null>(null)

  useLayoutEffect(() => {
    if (loading) {
      hadSkeletonRef.current = true
      return
    }
    if (!enabled || !hadSkeletonRef.current) return
    hadSkeletonRef.current = false
    const element = ref.current
    if (!element || typeof element.animate !== "function") return

    activeAnimationRef.current?.cancel()
    const reduced = isReducedMotion()
    const animation = element.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: reduced ? 100 : durationMs, easing: "ease-out" },
    )
    activeAnimationRef.current = animation
    const clear = () => {
      if (activeAnimationRef.current === animation) {
        activeAnimationRef.current = null
      }
    }
    animation.addEventListener?.("finish", clear, { once: true })
    animation.addEventListener?.("cancel", clear, { once: true })
  }, [durationMs, enabled, loading, ref])

  useEffect(() => () => {
    activeAnimationRef.current?.cancel()
    activeAnimationRef.current = null
  }, [])
}
