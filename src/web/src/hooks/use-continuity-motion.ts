"use client"

import { useLayoutEffect, useRef, type RefObject } from "react"
import {
  animateFlipBetweenRects,
  animateFlipFromRect,
  animateSlideFade,
  captureRect,
  type FlipOptions,
  type MotionRect,
} from "@/lib/motion/continuity"

/**
 * Expands a mounted popup/dialog/sheet element smoothly from a clicked trigger's
 * `originRect` using GPU-only FLIP (`transform`). Cancels cleanly on unmount or
 * rapid re-trigger so input is never locked.
 */
export function useFlipFromOrigin(
  ref: RefObject<HTMLElement | null>,
  originRect: MotionRect | null | undefined,
  active: boolean,
  options?: FlipOptions,
) {
  const { phoneMs, desktopMs, keyboard, easing, fadeIn } = options ?? {}
  useLayoutEffect(() => {
    if (!active || !originRect) return
    const element = ref.current
    if (!element) return
    const animation = animateFlipFromRect(element, originRect, {
      phoneMs,
      desktopMs,
      keyboard,
      easing,
      fadeIn,
    })
    return () => {
      animation?.cancel()
    }
  }, [active, desktopMs, easing, fadeIn, keyboard, originRect, phoneMs, ref])
}

/**
 * Smoothly morphs a persistent container (e.g., Sheet ↔ Fullscreen, UserBar
 * Inbox ↔ Profile ↔ Update, Thread Split ↔ Full) across layout changes keyed
 * by `morphKey` using GPU FLIP. Never animates window resize or breakpoint changes.
 */
export function useFlipMorph(
  ref: RefObject<HTMLElement | null>,
  morphKey: string | boolean | number,
  enabled = true,
  options?: FlipOptions,
) {
  const prevKeyRef = useRef(morphKey)
  const lastRectRef = useRef<MotionRect | null>(null)
  const animatingRef = useRef(false)
  const { phoneMs, desktopMs, keyboard, easing, fadeIn } = options ?? {}

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) {
      lastRectRef.current = null
      return
    }
    if (!animatingRef.current) {
      lastRectRef.current = captureRect(element)
    }
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      if (!animatingRef.current && ref.current) {
        lastRectRef.current = captureRect(ref.current)
      }
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [enabled, ref])

  useLayoutEffect(() => {
    const prevKey = prevKeyRef.current
    prevKeyRef.current = morphKey
    const element = ref.current
    if (!element) {
      lastRectRef.current = null
      return
    }
    const fromRect = lastRectRef.current
    const toRect = captureRect(element)
    lastRectRef.current = toRect
    if (!enabled || prevKey === morphKey || !fromRect || !toRect) return
    animatingRef.current = true
    const animation = animateFlipBetweenRects(element, fromRect, toRect, {
      phoneMs,
      desktopMs,
      keyboard,
      easing,
      fadeIn,
    })
    if (!animation) {
      animatingRef.current = false
      return
    }
    const settle = () => {
      animatingRef.current = false
      if (ref.current) {
        lastRectRef.current = captureRect(ref.current)
      }
    }
    animation.addEventListener?.("finish", settle, { once: true })
    animation.addEventListener?.("cancel", settle, { once: true })
    return () => {
      animatingRef.current = false
      animation.cancel()
    }
  }, [desktopMs, easing, enabled, fadeIn, keyboard, morphKey, phoneMs, ref])
}

/**
 * Slides an entering pane/panel into place when `active` flips from false -> true.
 */
export function useSlideFadeOnEnter(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  offset: { x?: number; y?: number },
  options?: FlipOptions,
) {
  const wasActiveRef = useRef(active)
  const { phoneMs, desktopMs, keyboard, easing } = options ?? {}
  const offsetX = offset.x
  const offsetY = offset.y

  useLayoutEffect(() => {
    const entered = active && !wasActiveRef.current
    wasActiveRef.current = active
    if (!entered) return
    const element = ref.current
    if (!element) return
    const animation = animateSlideFade(
      element,
      { x: offsetX, y: offsetY },
      { phoneMs, desktopMs, keyboard, easing },
    )
    return () => {
      animation?.cancel()
    }
  }, [active, desktopMs, easing, keyboard, offsetX, offsetY, phoneMs, ref])
}
