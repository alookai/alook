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

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

const COMPOSER_MORPH_EASE = "cubic-bezier(0.22, 1, 0.36, 1)"
const COMPOSER_MORPH_BASE_STYLE = {
  display: "flex",
  flexDirection: "column",
  justifyContent: "flex-end",
} as const
const COMPOSER_MORPH_BASE_RESET = {
  display: "",
  flexDirection: "",
  justifyContent: "",
} as const
const COMPOSER_MORPH_CLIP_STYLE = {
  borderRadius: "inherit",
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
  justifyContent: "flex-end",
  flex: "1 1 0%",
  height: "100%",
  maxHeight: "100%",
  minHeight: "0",
} as const
const COMPOSER_MORPH_CLIP_RESET = {
  borderRadius: "",
  overflow: "",
  display: "",
  flexDirection: "",
  justifyContent: "",
  flex: "",
  height: "",
  maxHeight: "",
  minHeight: "",
} as const

function resetComposerMorphStyles(
  slot: HTMLDivElement | null,
  base: HTMLDivElement | null,
  clip: HTMLDivElement | null,
  settledMinHeight = "",
) {
  if (slot) {
    slot.style.height = ""
    slot.style.minHeight = settledMinHeight
    slot.style.contain = ""
    slot.removeAttribute("data-composer-morphing")
  }
  if (base) Object.assign(base.style, COMPOSER_MORPH_BASE_RESET)
  if (clip) Object.assign(clip.style, COMPOSER_MORPH_CLIP_RESET)
}

function stopComposerMorph(
  activeAnimationRef: RefObject<TrackedAnimation | null>,
  slot: HTMLDivElement | null,
  base: HTMLDivElement | null,
  clip: HTMLDivElement | null,
  settledMinHeight = "",
) {
  detachAndCancel(activeAnimationRef)
  resetComposerMorphStyles(slot, base, clip, settledMinHeight)
}

/**
 * Bottom-anchored height morph for the unified ChatComposer canvas.
 * Text typing/wrapping/pasting (when `morphKey` does not change) syncs
 * immediately (0ms) via ResizeObserver with zero WAAPI lag. Structural tray
 * changes (reply bar or pending attachments changing `morphKey`) start a
 * pre-paint bottom-anchored WAAPI morph synchronously inside
 * `useIsomorphicLayoutEffect`, locking the outer slot to `max(from, to)` with
 * `contain: layout` and strictly clamping only inner `clipRef` to 100% height
 * so content never overflows `baseRef` while outer rings/shadows/stamps stay
 * unclipped.
 */
export function useComposerHeightMotion({
  slotRef,
  baseRef,
  clipRef,
  contentRef,
  scopeKey,
  morphKey,
  enabled = true,
  growDurationMs = 135,
  shrinkDurationMs = 115,
}: {
  slotRef: RefObject<HTMLDivElement | null>
  baseRef: RefObject<HTMLDivElement | null>
  clipRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  scopeKey?: string
  morphKey?: string
  enabled?: boolean
  growDurationMs?: number
  shrinkDurationMs?: number
}) {
  const activeAnimationRef = useRef<TrackedAnimation | null>(null)
  const prevSizeRef = useRef<{ width: number; height: number } | null>(null)
  const prevMorphKeyRef = useRef<string | undefined>(morphKey)
  const morphReadyRef = useRef(false)

  useIsomorphicLayoutEffect(() => {
    const slot = slotRef.current
    const base = baseRef.current
    const clip = clipRef.current
    const content = contentRef.current

    prevSizeRef.current = null
    morphReadyRef.current = false
    stopComposerMorph(activeAnimationRef, slot, base, clip)

    if (!enabled || !slot || !base || !clip || !content || typeof ResizeObserver === "undefined") {
      return
    }

    const initialWidth = content.offsetWidth
    const initialHeight = content.offsetHeight
    if (initialWidth > 0 && initialHeight > 0) {
      const borderY = Math.max(0, base.offsetHeight - base.clientHeight)
      prevSizeRef.current = { width: initialWidth, height: initialHeight }
      slot.style.minHeight = `${initialHeight + borderY}px`
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const box = entry.borderBoxSize?.[0]
      const nextHeight = box ? box.blockSize : entry.contentRect.height
      const nextWidth = box ? box.inlineSize : entry.contentRect.width
      if (nextHeight <= 0 || nextWidth <= 0) {
        prevSizeRef.current = null
        stopComposerMorph(activeAnimationRef, slot, base, clip)
        return
      }
      const prev = prevSizeRef.current
      prevSizeRef.current = { width: nextWidth, height: nextHeight }
      const borderY = Math.max(0, base.offsetHeight - base.clientHeight)
      const toHeight = nextHeight + borderY

      if (!prev) {
        slot.style.minHeight = `${toHeight}px`
        return
      }
      if (Math.abs(nextWidth - prev.width) > 1) {
        stopComposerMorph(activeAnimationRef, slot, base, clip)
        return
      }
      if (Math.abs(nextHeight - prev.height) < 2) {
        if (!activeAnimationRef.current) slot.style.minHeight = `${toHeight}px`
        return
      }
      stopComposerMorph(activeAnimationRef, slot, base, clip, `${toHeight}px`)
    })

    observer.observe(content)
    return () => {
      observer.disconnect()
      stopComposerMorph(activeAnimationRef, slot, base, clip)
    }
  }, [baseRef, clipRef, contentRef, enabled, scopeKey, slotRef])

  useIsomorphicLayoutEffect(() => {
    const prevMorphKey = prevMorphKeyRef.current
    prevMorphKeyRef.current = morphKey

    if (!morphReadyRef.current) {
      morphReadyRef.current = true
      return
    }
    if (!enabled || prevMorphKey === morphKey) return

    const slot = slotRef.current
    const base = baseRef.current
    const clip = clipRef.current
    const content = contentRef.current
    if (!slot || !base || !clip || !content) return

    const nextWidth = content.offsetWidth
    const nextHeight = content.offsetHeight
    if (nextHeight <= 0 || nextWidth <= 0) {
      prevSizeRef.current = null
      stopComposerMorph(activeAnimationRef, slot, base, clip)
      return
    }

    const prev = prevSizeRef.current
    prevSizeRef.current = { width: nextWidth, height: nextHeight }
    const borderY = Math.max(0, base.offsetHeight - base.clientHeight)
    const toHeight = nextHeight + borderY

    if (!prev || Math.abs(nextWidth - prev.width) > 1) {
      stopComposerMorph(activeAnimationRef, slot, base, clip, `${toHeight}px`)
      return
    }

    const fromHeight = activeAnimationRef.current ? base.offsetHeight : prev.height + borderY
    if (Math.abs(toHeight - fromHeight) < 2 || isReducedMotion() || typeof base.animate !== "function") {
      stopComposerMorph(activeAnimationRef, slot, base, clip, `${toHeight}px`)
      return
    }

    stopComposerMorph(activeAnimationRef, slot, base, clip)

    const isShrink = toHeight < fromHeight
    const lockedHeight = `${Math.max(fromHeight, toHeight)}px`
    slot.style.height = lockedHeight
    slot.style.minHeight = lockedHeight
    slot.style.contain = "layout"
    slot.setAttribute("data-composer-morphing", "true")
    Object.assign(base.style, COMPOSER_MORPH_BASE_STYLE)
    Object.assign(clip.style, COMPOSER_MORPH_CLIP_STYLE)

    const animation = base.animate(
      [{ height: `${fromHeight}px` }, { height: `${toHeight}px` }],
      {
        duration: isShrink ? shrinkDurationMs : growDurationMs,
        easing: COMPOSER_MORPH_EASE,
      },
    )
    trackAnimation(activeAnimationRef, animation, base, undefined, () => {
      resetComposerMorphStyles(slot, base, clip, `${toHeight}px`)
    })
  }, [baseRef, clipRef, contentRef, enabled, growDurationMs, morphKey, scopeKey, shrinkDurationMs, slotRef])
}
