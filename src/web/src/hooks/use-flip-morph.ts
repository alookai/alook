"use client"

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react"
import { captureFlightRect, computeFlightTransform, FLIGHT_EASE, type FlightRect } from "@/lib/motion/lightbox-flight"

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

/**
 * GPU FLIP morph for containers that smoothly change geometry on a discrete
 * state toggle (e.g. Sheet <-> Fullscreen without remounting an iframe).
 * React-Compiler-safe: never reads or writes refs during render; tracks live
 * size via ResizeObserver + useLayoutEffect.
 */
export function useFlipMorph(
  ref: RefObject<HTMLElement | null>,
  key: string | number | boolean,
  enabled = true,
  durationMs = 320,
) {
  const prevRectRef = useRef<FlightRect | null>(null)
  const prevKeyRef = useRef<string | number | boolean>(key)
  const animationRef = useRef<Animation | null>(null)

  useEffect(() => {
    if (!enabled) {
      prevRectRef.current = null
      return
    }
    const element = ref.current
    if (!element) return
    prevRectRef.current = captureFlightRect(element)
    if (typeof ResizeObserver !== "function") return
    const observer = new ResizeObserver(() => {
      if (animationRef.current) return
      const rect = captureFlightRect(element)
      if (rect) prevRectRef.current = rect
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [enabled, ref])

  useLayoutEffect(() => {
    const keyChanged = prevKeyRef.current !== key
    prevKeyRef.current = key
    const element = ref.current
    if (!enabled || !element) {
      prevRectRef.current = null
      return
    }
    const nextRect = captureFlightRect(element)
    const prevRect = prevRectRef.current
    prevRectRef.current = nextRect
    if (!keyChanged || !prevRect || !nextRect) return
    if (prefersReducedMotion() || typeof element.animate !== "function") return
    const fromTransform = computeFlightTransform(prevRect, nextRect)
    if (!fromTransform) return
    animationRef.current?.cancel()
    const animation = element.animate(
      [
        { transform: fromTransform },
        { transform: "translate3d(0, 0, 0) scale(1, 1)" },
      ],
      { duration: durationMs, easing: FLIGHT_EASE },
    )
    animationRef.current = animation
    const clear = () => {
      if (animationRef.current === animation) {
        animationRef.current = null
        prevRectRef.current = captureFlightRect(element)
      }
    }
    animation.addEventListener?.("finish", clear, { once: true })
    animation.addEventListener?.("cancel", clear, { once: true })
    return () => {
      animation.cancel()
    }
  }, [durationMs, enabled, key, ref])
}
