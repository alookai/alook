"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { captureFlightRect, FLIGHT_EASE, type FlightRect } from "@/lib/motion/lightbox-flight"

const OPEN_DURATION_MS = 320
const SWITCH_DURATION_MS = 280
const REDUCED_FADE_MS = 150

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

/**
 * Hardware-accelerated morph for the desktop UserBar popover (Inbox / Profile / Update):
 * - On open: expands smoothly out of the bottom-left UserBar pill's width and
 *   anchor edge using pure GPU transform + opacity (keeping the card border,
 *   header, and shadow intact on every frame).
 * - On mode switch while open (e.g. Inbox <-> Profile): smoothly morphs the
 *   panel's scale/position from the previous mode's dimensions to the new one.
 *
 * Returns a callback ref to attach to the popover's inner card container so
 * that Base UI's deferred portal mount still fires the open morph before first paint.
 */
export function useUserBarMorph({
  cardRef,
  anchorRef,
  open,
  modeKey,
}: {
  cardRef: RefObject<HTMLDivElement | null>
  anchorRef: RefObject<HTMLElement | null>
  open: boolean
  modeKey: string
}) {
  const [cardElement, setCardElement] = useState<HTMLDivElement | null>(null)
  const animatedOpenRef = useRef(false)
  const prevModeRef = useRef(modeKey)
  const prevRectRef = useRef<FlightRect | null>(null)
  const animationRef = useRef<Animation | null>(null)

  const bindCardRef = useCallback((node: HTMLDivElement | null) => {
    cardRef.current = node
    setCardElement(node)
  }, [cardRef])

  useEffect(() => {
    if (!open || !cardElement) {
      prevRectRef.current = null
      return
    }
    if (typeof ResizeObserver !== "function") return
    const observer = new ResizeObserver(() => {
      if (animationRef.current) return
      const rect = captureFlightRect(cardElement)
      if (rect) prevRectRef.current = rect
    })
    observer.observe(cardElement)
    return () => observer.disconnect()
  }, [cardElement, open])

  useLayoutEffect(() => {
    if (!open) {
      animationRef.current?.cancel()
      animationRef.current = null
      animatedOpenRef.current = false
      prevRectRef.current = null
      return
    }

    if (!cardElement || typeof cardElement.animate !== "function") return
    const panelRect = captureFlightRect(cardElement)
    if (!panelRect) return

    const justOpened = !animatedOpenRef.current
    const modeChanged = animatedOpenRef.current && prevModeRef.current !== modeKey
    animatedOpenRef.current = true
    prevModeRef.current = modeKey

    const prevRect = prevRectRef.current
    prevRectRef.current = panelRect

    if (!justOpened && !modeChanged) return

    if (prefersReducedMotion()) {
      animationRef.current?.cancel()
      animationRef.current = cardElement.animate(
        [{ opacity: 0 }, { opacity: 1 }],
        { duration: REDUCED_FADE_MS, easing: "ease-out" },
      )
      return
    }

    let keyframes: Keyframe[]
    let duration: number

    if (justOpened) {
      if (modeKey === "inbox") {
        keyframes = [
          {
            transform: "translate3d(20px, 18px, 0) scale(0.8, 0.68)",
            opacity: 0,
          },
          {
            opacity: 1,
            offset: 0.3,
          },
          {
            transform: "translate3d(-2px, -2px, 0) scale(1.012, 1.015)",
            opacity: 1,
            offset: 0.72,
          },
          {
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            opacity: 1,
          },
        ]
        duration = 280
      } else {
        const pillRect = captureFlightRect(anchorRef.current)
        const isTall = panelRect.height > 400
        const rawRatio = pillRect ? pillRect.width / panelRect.width : 0.8
        const sx = isTall
          ? Math.max(0.68, Math.min(0.86, rawRatio))
          : Math.max(0.76, Math.min(0.84, rawRatio))
        const sy = isTall ? 0.56 : 0.64
        const gapY = pillRect
          ? Math.max(16, Math.min(28, pillRect.top - (panelRect.top + panelRect.height) + 18))
          : 22
        keyframes = [
          {
            transform: `translate3d(0, ${gapY.toFixed(1)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`,
            opacity: 0,
          },
          {
            opacity: 1,
            offset: 0.3,
          },
          {
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            opacity: 1,
          },
        ]
        duration = isTall ? 340 : OPEN_DURATION_MS
      }
    } else if (prevRect) {
      const sx = Math.max(0.55, Math.min(1.6, prevRect.width / panelRect.width))
      const sy = Math.max(0.45, Math.min(2.2, prevRect.height / panelRect.height))
      if (Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) {
        return
      }
      const dx = prevRect.left - panelRect.left
      const dy = (prevRect.top + prevRect.height) - (panelRect.top + panelRect.height)
      keyframes = [
        {
          transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`,
        },
        {
          transform: "translate3d(0, 0, 0) scale(1, 1)",
        },
      ]
      duration = SWITCH_DURATION_MS
    } else {
      return
    }

    animationRef.current?.cancel()
    const animation = cardElement.animate(keyframes, { duration, easing: FLIGHT_EASE })
    animationRef.current = animation
    const clear = () => {
      if (animationRef.current === animation) {
        animationRef.current = null
        prevRectRef.current = captureFlightRect(cardElement)
      }
    }
    animation.addEventListener?.("finish", clear, { once: true })
    animation.addEventListener?.("cancel", clear, { once: true })
    return () => {
      animation.cancel()
    }
  }, [anchorRef, cardElement, modeKey, open])

  return bindCardRef
}
