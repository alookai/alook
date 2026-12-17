"use client"

import { useSyncExternalStore } from "react"

const SAFE_BOUNDS_SELECTOR = '[data-slot="app-safe-bounds"]'

const listeners = new Set<() => void>()
let cachedElement: HTMLElement | null = null
let cachedRect: DOMRect | undefined
let cachedViewportWidth = 0
let cachedViewportHeight = 0
let resizeObserver: ResizeObserver | null = null
let attached = false
let invalidationAttached = false

function rectsEqual(a: DOMRect | undefined, b: DOMRect | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.top === b.top
    && a.right === b.right
    && a.bottom === b.bottom
    && a.left === b.left
    && a.width === b.width
    && a.height === b.height
  )
}

function viewportMatchesCache(): boolean {
  return (
    typeof window === "undefined"
    || (window.innerWidth === cachedViewportWidth && window.innerHeight === cachedViewportHeight)
  )
}

function ensureResizeObserver(): ResizeObserver | null {
  if (!resizeObserver && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(handleBoundaryChange)
  }
  return resizeObserver
}

function resolveSafeBoundsElement(): HTMLElement | null {
  if (cachedElement && cachedElement.isConnected) return cachedElement
  if (typeof document === "undefined") {
    cachedElement = null
    return null
  }
  const next = document.querySelector<HTMLElement>(SAFE_BOUNDS_SELECTOR)
  if (next !== cachedElement) {
    if (cachedElement && resizeObserver) resizeObserver.unobserve(cachedElement)
    cachedElement = next
    if (cachedElement && attached) {
      ensureResizeObserver()?.observe(cachedElement)
    }
  }
  return cachedElement
}

function measureAndUpdate(notify: boolean): DOMRect | undefined {
  const element = resolveSafeBoundsElement()
  const next = element ? element.getBoundingClientRect() : undefined
  if (typeof window !== "undefined") {
    cachedViewportWidth = window.innerWidth
    cachedViewportHeight = window.innerHeight
  }
  if (rectsEqual(cachedRect, next)) return cachedRect
  cachedRect = next
  if (notify) {
    for (const listener of listeners) listener()
  }
  return cachedRect
}

function handleBoundaryChange() {
  measureAndUpdate(true)
}

function detachPassiveInvalidation() {
  if (!invalidationAttached || typeof window === "undefined") return
  invalidationAttached = false
  window.removeEventListener("resize", invalidateCachedRect)
  window.visualViewport?.removeEventListener("resize", invalidateCachedRect)
  window.removeEventListener("alook:geometry-ready", invalidateCachedRect)
  window.removeEventListener("alook:geometry-change", invalidateCachedRect)
  window.removeEventListener("alook:keyboard-change", invalidateCachedRect)
}

function invalidateCachedRect() {
  cachedRect = undefined
  detachPassiveInvalidation()
}

function attachPassiveInvalidation() {
  if (invalidationAttached || attached || cachedRect === undefined || typeof window === "undefined") return
  invalidationAttached = true
  window.addEventListener("resize", invalidateCachedRect, { passive: true })
  window.visualViewport?.addEventListener("resize", invalidateCachedRect, { passive: true })
  window.addEventListener("alook:geometry-ready", invalidateCachedRect, { passive: true })
  window.addEventListener("alook:geometry-change", invalidateCachedRect, { passive: true })
  window.addEventListener("alook:keyboard-change", invalidateCachedRect, { passive: true })
}

function attachListeners() {
  if (attached || typeof window === "undefined") return
  detachPassiveInvalidation()
  attached = true
  const element = resolveSafeBoundsElement()
  if (element) {
    ensureResizeObserver()?.observe(element)
  }
  window.addEventListener("resize", handleBoundaryChange)
  window.visualViewport?.addEventListener("resize", handleBoundaryChange)
  window.addEventListener("alook:geometry-ready", handleBoundaryChange)
  window.addEventListener("alook:geometry-change", handleBoundaryChange)
  window.addEventListener("alook:keyboard-change", handleBoundaryChange)
  if (!element || !element.isConnected || cachedRect === undefined || !viewportMatchesCache()) {
    measureAndUpdate(false)
  }
}

function detachListeners() {
  if (!attached || typeof window === "undefined") return
  attached = false
  resizeObserver?.disconnect()
  resizeObserver = null
  window.removeEventListener("resize", handleBoundaryChange)
  window.visualViewport?.removeEventListener("resize", handleBoundaryChange)
  window.removeEventListener("alook:geometry-ready", handleBoundaryChange)
  window.removeEventListener("alook:geometry-change", handleBoundaryChange)
  window.removeEventListener("alook:keyboard-change", handleBoundaryChange)
  if (cachedElement && !cachedElement.isConnected) {
    cachedElement = null
    cachedRect = undefined
    detachPassiveInvalidation()
  } else if (cachedRect !== undefined) {
    attachPassiveInvalidation()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  const wasAttached = attached
  attachListeners()
  if (wasAttached && (!cachedElement || !cachedElement.isConnected || cachedRect === undefined || !viewportMatchesCache())) {
    // Re-check element connectivity when a new subscriber mounts after DOM updates.
    measureAndUpdate(false)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) detachListeners()
  }
}

function getSnapshot(): DOMRect | undefined {
  if (attached) {
    if (!cachedElement || !cachedElement.isConnected || !viewportMatchesCache()) {
      return measureAndUpdate(false)
    }
    return cachedRect
  }
  if (typeof document === "undefined") return undefined
  if (cachedElement && cachedElement.isConnected && cachedRect !== undefined && viewportMatchesCache()) {
    return cachedRect
  }
  return measureAndUpdate(false)
}

const getServerSnapshot = (): DOMRect | undefined => undefined
const noopSubscribe = () => () => {}

export function useSafeAreaBoundary(enabled = true): DOMRect | undefined {
  return useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled ? getSnapshot : getServerSnapshot,
    getServerSnapshot,
  )
}
