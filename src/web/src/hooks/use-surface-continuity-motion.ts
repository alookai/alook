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
