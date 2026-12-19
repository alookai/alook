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
  onDetach?: () => void,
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
    onDetach?.()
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

const COMPOSER_MORPH_EASE = "cubic-bezier(0.22, 1, 0.36, 1)"
const COMPOSER_MORPH_RESET_STYLE = {
  position: "",
  left: "",
  right: "",
  bottom: "",
  zIndex: "",
  overflow: "",
  display: "",
  flexDirection: "",
  justifyContent: "",
} as const
const COMPOSER_MORPH_BASE_STYLE = {
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
  justifyContent: "flex-end",
} as const
const COMPOSER_MORPH_SHRINK_STYLE = {
  ...COMPOSER_MORPH_BASE_STYLE,
  position: "absolute",
  left: "0",
  right: "0",
  bottom: "0",
  zIndex: "10",
} as const

/**
 * Bottom-anchored height morph for the unified ChatComposer canvas.
 * Observes the inner content wrapper via ResizeObserver (zero feedback loop,
 * zero getBoundingClientRect/getComputedStyle) and locks the outer slot to the
 * settled target height once while WAAPI morphs `community-composer-base`
 * height smoothly with intact borders, rounded corners, and shadows.
 */
export function useComposerHeightMotion({
  slotRef,
  baseRef,
  contentRef,
  scopeKey,
  enabled = true,
  growDurationMs = 220,
  shrinkDurationMs = 190,
}: {
  slotRef: RefObject<HTMLDivElement | null>
  baseRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  scopeKey?: string
  enabled?: boolean
  growDurationMs?: number
  shrinkDurationMs?: number
}) {
  const activeAnimationRef = useRef<TrackedAnimation | null>(null)
  const prevSizeRef = useRef<{ width: number; height: number } | null>(null)

  useEffect(() => {
    const slot = slotRef.current
    const base = baseRef.current
    const content = contentRef.current

    const resetStyles = () => {
      if (slot) slot.style.height = ""
      if (base) Object.assign(base.style, COMPOSER_MORPH_RESET_STYLE)
    }
    const stopActive = () => {
      detachAndCancel(activeAnimationRef)
      resetStyles()
    }

    prevSizeRef.current = null
    if (!enabled || !slot || !base || !content || typeof ResizeObserver === "undefined") {
      stopActive()
      return
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const box = entry.borderBoxSize?.[0]
      const nextHeight = box ? box.blockSize : entry.contentRect.height
      const nextWidth = box ? box.inlineSize : entry.contentRect.width
      const prev = prevSizeRef.current
      prevSizeRef.current = { width: nextWidth, height: nextHeight }

      if (!prev || nextHeight <= 0) return
      if (Math.abs(nextWidth - prev.width) > 1) {
        stopActive()
        return
      }
      if (Math.abs(nextHeight - prev.height) < 2) return
      if (isReducedMotion() || typeof base.animate !== "function") {
        stopActive()
        return
      }

      const borderY = Math.max(0, base.offsetHeight - base.clientHeight)
      const fromHeight = activeAnimationRef.current ? base.offsetHeight : prev.height + borderY
      const toHeight = nextHeight + borderY
      if (Math.abs(toHeight - fromHeight) < 2) {
        stopActive()
        return
      }

      stopActive()

      const isShrink = toHeight < fromHeight
      slot.style.height = `${toHeight}px`
      Object.assign(base.style, isShrink ? COMPOSER_MORPH_SHRINK_STYLE : COMPOSER_MORPH_BASE_STYLE)

      const animation = base.animate(
        [{ height: `${fromHeight}px` }, { height: `${toHeight}px` }],
        {
          duration: isShrink ? shrinkDurationMs : growDurationMs,
          easing: COMPOSER_MORPH_EASE,
        },
      )
      trackAnimation(activeAnimationRef, animation, base, undefined, resetStyles)
    })

    observer.observe(content)
    return () => {
      observer.disconnect()
      stopActive()
    }
  }, [baseRef, contentRef, enabled, growDurationMs, scopeKey, shrinkDurationMs, slotRef])
}
