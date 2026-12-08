"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { tid } from "@/lib/community/testids"
import { captureFlightRect, FLIGHT_EASE, type FlightRect } from "@/lib/motion/lightbox-flight"

const OPEN_DURATION_MS = 300
const INBOX_OPEN_DURATION_MS = 280
const OPEN_OPACITY_DURATION_MS = 140
const SWITCH_DURATION_MS = 260
const REDUCED_FADE_MS = 150
const MAX_POSITIONER_WAIT_FRAMES = 2

type TrackedMorph = {
  animations: Animation[]
  detach: () => void
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

function isPositionerHidden(element: HTMLElement): boolean {
  const positioner = element.closest<HTMLElement>('[data-slot="popover-positioner"]')
  if (!positioner || typeof getComputedStyle !== "function") return false
  const opacity = getComputedStyle(positioner).opacity
  return opacity === "0"
}

function resolveInboxTransformOrigin(
  cardElement: HTMLElement,
  panelRect: FlightRect,
  anchorElement: HTMLElement | null,
): string {
  const trigger = anchorElement?.querySelector<HTMLElement>(`[data-testid="${tid.inboxTrigger}"]`)
  const triggerRect = captureFlightRect(trigger)
  if (!triggerRect || panelRect.width <= 0) return "45% 100%"
  const centerX = triggerRect.left + triggerRect.width / 2
  const percent = ((centerX - panelRect.left) / panelRect.width) * 100
  const clamped = Math.max(12, Math.min(88, percent))
  return `${clamped.toFixed(1)}% 100%`
}

/**
 * Hardware-accelerated morph for the desktop UserBar popover (Inbox / Profile / Update):
 * - On open: expands smoothly out of the UserBar trigger using uniform-keyframe
 *   GPU transform + opacity animations (offloaded cleanly to WebKit Core Animation).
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
  const activeMorphRef = useRef<TrackedMorph | null>(null)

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
      if (activeMorphRef.current) return
      const rect = captureFlightRect(cardElement)
      if (rect) prevRectRef.current = rect
    })
    observer.observe(cardElement)
    return () => observer.disconnect()
  }, [cardElement, open])

  useLayoutEffect(() => {
    const stopActive = () => {
      const current = activeMorphRef.current
      if (!current) return
      activeMorphRef.current = null
      current.detach()
      for (const animation of current.animations) animation.cancel()
    }

    if (!open) {
      stopActive()
      animatedOpenRef.current = false
      prevRectRef.current = null
      return
    }

    const target = cardRef.current
    if (!target || typeof target.animate !== "function") return

    let cancelled = false
    let waitRafId: number | null = null

    const startMorph = () => {
      if (cancelled) return
      const panelRect = captureFlightRect(target)
      if (!panelRect) return

      const justOpened = !animatedOpenRef.current
      const modeChanged = animatedOpenRef.current && prevModeRef.current !== modeKey
      animatedOpenRef.current = true
      prevModeRef.current = modeKey

      const prevRect = prevRectRef.current
      prevRectRef.current = panelRect

      if (modeKey === "inbox") {
        target.style.transformOrigin = resolveInboxTransformOrigin(target, panelRect, anchorRef.current)
      } else {
        target.style.transformOrigin = ""
      }

      if (!justOpened && !modeChanged) return

      stopActive()
      const previousWillChange = target.style.willChange
      const restoreWillChange = () => {
        target.style.willChange = previousWillChange
      }

      if (prefersReducedMotion()) {
        target.style.willChange = "opacity"
        const fade = target.animate(
          [{ opacity: 0 }, { opacity: 1 }],
          { duration: REDUCED_FADE_MS, easing: "ease-out" },
        )
        const detach = () => {
          fade.removeEventListener?.("finish", onDone)
          fade.removeEventListener?.("cancel", onDone)
          restoreWillChange()
        }
        const onDone = () => {
          detach()
          if (activeMorphRef.current?.animations[0] === fade) {
            activeMorphRef.current = null
            prevRectRef.current = captureFlightRect(target)
          }
        }
        activeMorphRef.current = { animations: [fade], detach }
        fade.addEventListener?.("finish", onDone, { once: true })
        fade.addEventListener?.("cancel", onDone, { once: true })
        return
      }

      let transformKeyframes: Keyframe[]
      let duration: number
      let animateOpacity = false

      if (justOpened) {
        animateOpacity = true
        if (modeKey === "inbox") {
          transformKeyframes = [
            { transform: "translate3d(0, 14px, 0) scale(0.92)" },
            { transform: "translate3d(0, 0, 0) scale(1)" },
          ]
          duration = INBOX_OPEN_DURATION_MS
        } else {
          const pillRect = captureFlightRect(anchorRef.current)
          const isTall = panelRect.height > 400
          const rawRatio = pillRect ? pillRect.width / panelRect.width : 0.85
          const sx = isTall
            ? Math.max(0.84, Math.min(0.94, rawRatio))
            : Math.max(0.86, Math.min(0.94, rawRatio))
          const sy = isTall ? 0.88 : 0.9
          const gapY = pillRect
            ? Math.max(12, Math.min(20, pillRect.top - (panelRect.top + panelRect.height) + 14))
            : 16
          transformKeyframes = [
            { transform: `translate3d(0, ${gapY.toFixed(1)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})` },
            { transform: "translate3d(0, 0, 0) scale(1, 1)" },
          ]
          duration = isTall ? 310 : OPEN_DURATION_MS
        }
      } else if (prevRect) {
        const sx = Math.max(0.55, Math.min(1.6, prevRect.width / panelRect.width))
        const sy = Math.max(0.45, Math.min(2.2, prevRect.height / panelRect.height))
        if (Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) {
          return
        }
        const dx = prevRect.left - panelRect.left
        const dy = (prevRect.top + prevRect.height) - (panelRect.top + panelRect.height)
        transformKeyframes = [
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

      target.style.willChange = animateOpacity ? "transform, opacity" : "transform"
      const transformAnim = target.animate(transformKeyframes, {
        duration,
        easing: FLIGHT_EASE,
        fill: "backwards",
      })
      const animations: Animation[] = [transformAnim]
      if (animateOpacity) {
        animations.push(
          target.animate(
            [{ opacity: 0 }, { opacity: 1 }],
            { duration: OPEN_OPACITY_DURATION_MS, easing: "ease-out", fill: "backwards" },
          ),
        )
      }
      const detach = () => {
        transformAnim.removeEventListener?.("finish", onDone)
        transformAnim.removeEventListener?.("cancel", onDone)
        restoreWillChange()
      }
      const onDone = () => {
        detach()
        if (activeMorphRef.current?.animations[0] === transformAnim) {
          activeMorphRef.current = null
          prevRectRef.current = captureFlightRect(target)
        }
      }
      activeMorphRef.current = { animations, detach }
      transformAnim.addEventListener?.("finish", onDone, { once: true })
      transformAnim.addEventListener?.("cancel", onDone, { once: true })
    }

    if (!animatedOpenRef.current && typeof requestAnimationFrame === "function" && isPositionerHidden(target)) {
      let remaining = MAX_POSITIONER_WAIT_FRAMES
      const waitForPositioner = () => {
        waitRafId = null
        if (cancelled) return
        if (remaining > 0 && isPositionerHidden(target)) {
          remaining -= 1
          waitRafId = requestAnimationFrame(waitForPositioner)
          return
        }
        startMorph()
      }
      waitRafId = requestAnimationFrame(waitForPositioner)
    } else {
      startMorph()
    }

    return () => {
      cancelled = true
      if (waitRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(waitRafId)
      }
      stopActive()
    }
  }, [anchorRef, cardElement, cardRef, modeKey, open])

  return bindCardRef
}
