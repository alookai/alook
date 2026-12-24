"use client"

import { useEffect, type RefObject } from "react"

const DESKTOP_SNAP_QUERY = "(hover: hover) and (pointer: fine) and (min-width: 640px) and (prefers-reduced-motion: no-preference)"
const ANCHORS = '[data-landing-scroll-anchor], [data-testid="landing-hero"]'
const EDGE_EPSILON = 4
const INTENT_THRESHOLD = 12
const UPWARD_START_MARGIN = 80
const SETTLE_DELAY_MS = 140
const GESTURE_RESET_MS = 220

export function landingScrollTop(target: HTMLElement) {
  const anchor = target.matches(ANCHORS) ? target : target.querySelector<HTMLElement>(ANCHORS) ?? target
  const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
  const offset = anchor.dataset.testid === "landing-hero" ? 0 : 88
  return Math.max(0, Math.min(max, window.scrollY + anchor.getBoundingClientRect().top - offset))
}

export function useLandingScrollSnap(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    let cleanup: (() => void) | undefined
    const timer = window.setTimeout(() => {
      if (root.current) cleanup = attachLandingScrollSnap(root.current)
    }, 0)
    return () => {
      window.clearTimeout(timer)
      cleanup?.()
    }
  }, [root])
}

/**
 * Snaps exclusively between Hero (y = 0) and Section 2's anchor top on desktop
 * fine-pointer viewports (>= 640px, reduced motion off) while leaving mobile,
 * touch swipes, and all scrolling at or below Section 2 completely native and free.
 * Registers only passive scroll/wheel/touch listeners so compositor scrolling is never blocked.
 */
export function attachLandingScrollSnap(root: HTMLElement) {
  const desktopSnap = window.matchMedia(DESKTOP_SNAP_QUERY)
  let attached = false
  let frame = 0
  let animatingDirection = 0
  let settleTimer = 0
  let resetTimer = 0
  let cachedSection2Top: number | null = null
  let lastY = 0
  let gestureStartY = 0
  let direction = 0
  let inGesture = false
  let touching = false

  const measureSection2Top = () => {
    const anchor = root.querySelector<HTMLElement>("[data-landing-scroll-anchor]")
    if (!anchor || anchor.getClientRects().length === 0) return null
    const top = landingScrollTop(anchor)
    return top > EDGE_EPSILON * 2 ? top : null
  }
  const cancelAnimation = () => { window.cancelAnimationFrame(frame); frame = 0; animatingDirection = 0 }
  const clearTimers = () => { window.clearTimeout(settleTimer); window.clearTimeout(resetTimer); settleTimer = 0; resetTimer = 0 }
  const resetGesture = () => { inGesture = false; direction = 0 }
  const cancelAll = () => { cancelAnimation(); clearTimers(); cachedSection2Top = null; resetGesture(); lastY = window.scrollY }

  const animate = (target: number) => {
    clearTimers()
    cancelAnimation()
    const start = window.scrollY
    const distance = target - start
    if (Math.abs(distance) < EDGE_EPSILON) return
    animatingDirection = Math.sign(distance)
    const began = performance.now()
    const duration = Math.min(420, Math.max(240, Math.abs(distance) * 0.36))
    const finish = () => { cancelAnimation(); resetGesture(); lastY = window.scrollY }
    const tick = (now: number) => {
      if ((distance > 0 && window.scrollY >= target) || (distance < 0 && window.scrollY <= target)) { finish(); return }
      const progress = Math.min(1, (now - began) / duration)
      window.scrollTo({ top: start + distance * (1 - (1 - progress) ** 3), behavior: "instant" })
      lastY = window.scrollY
      if (progress < 1) frame = window.requestAnimationFrame(tick)
      else finish()
    }
    frame = window.requestAnimationFrame(tick)
  }

  const settleNow = () => {
    clearTimers()
    if (document.hidden || frame || touching || !inGesture) return
    const y = window.scrollY
    const startY = gestureStartY
    const dir = direction
    resetGesture()
    cachedSection2Top = measureSection2Top()
    if (cachedSection2Top === null || y <= EDGE_EPSILON || y >= cachedSection2Top - EDGE_EPSILON) return

    const target =
      dir > 0
        ? y >= INTENT_THRESHOLD ? cachedSection2Top : 0
        : startY > cachedSection2Top + UPWARD_START_MARGIN
          ? y <= cachedSection2Top * 0.5 ? 0 : cachedSection2Top
          : y <= cachedSection2Top - INTENT_THRESHOLD ? 0 : cachedSection2Top
    animate(target)
  }

  const scheduleSettle = (delay = SETTLE_DELAY_MS) => {
    window.clearTimeout(settleTimer)
    settleTimer = window.setTimeout(settleNow, delay)
  }

  const onScroll = () => {
    const y = window.scrollY
    const delta = y - lastY
    lastY = y
    if (frame || document.hidden || Math.abs(delta) < 0.5) return
    if (!inGesture) { inGesture = true; gestureStartY = y - delta }
    direction = Math.sign(delta)

    const inSnapZone = y > EDGE_EPSILON && y < window.innerHeight * 2 && (() => {
      if (cachedSection2Top === null) cachedSection2Top = measureSection2Top()
      return cachedSection2Top !== null && y < cachedSection2Top - EDGE_EPSILON
    })()

    if (inSnapZone) {
      window.clearTimeout(resetTimer)
      if (!touching) scheduleSettle(SETTLE_DELAY_MS)
    } else {
      clearTimers()
      resetTimer = window.setTimeout(() => { if (!touching && !frame) resetGesture() }, GESTURE_RESET_MS)
    }
  }

  const onScrollEnd = () => { if (!frame && !touching && inGesture) settleNow() }
  const onTouchStart = () => { touching = true; cancelAll() }
  const onTouchEnd = () => { touching = false; resetGesture() }
  const onWheel = (event: WheelEvent) => {
    const sign = Math.sign(event.deltaY)
    if (frame && sign !== 0 && sign !== animatingDirection) cancelAnimation()
  }
  const onPointerDown = () => { if (frame) cancelAnimation() }
  const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") cancelAll(); else if (frame) cancelAnimation() }
  const onVisibility = () => { if (document.hidden) cancelAll() }

  const cleanups: Array<() => void> = []
  const listen = (target: EventTarget, type: string, listener: EventListener, options?: AddEventListenerOptions) => {
    target.addEventListener(type, listener, options)
    cleanups.push(() => target.removeEventListener(type, listener, options))
  }

  const detach = () => {
    if (!attached) return
    attached = false
    touching = false
    cancelAll()
    while (cleanups.length > 0) cleanups.pop()?.()
  }

  const attach = () => {
    attached = true
    touching = false
    lastY = window.scrollY
    gestureStartY = lastY
    const passive: AddEventListenerOptions = { passive: true }
    listen(window, "scroll", onScroll, passive)
    listen(window, "scrollend", onScrollEnd, passive)
    listen(window, "wheel", onWheel as EventListener, passive)
    listen(window, "pointerdown", onPointerDown, passive)
    listen(window, "touchstart", onTouchStart, passive)
    listen(window, "touchend", onTouchEnd, passive)
    listen(window, "touchcancel", onTouchEnd, passive)
    listen(window, "keydown", onKeyDown as EventListener)
    listen(window, "resize", cancelAll)
    listen(document, "visibilitychange", onVisibility)
  }

  const sync = () => {
    if (desktopSnap.matches) {
      if (!attached) attach()
    } else {
      detach()
    }
  }

  sync()
  desktopSnap.addEventListener("change", sync)

  return () => {
    desktopSnap.removeEventListener("change", sync)
    detach()
  }
}
