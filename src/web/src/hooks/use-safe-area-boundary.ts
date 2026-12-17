"use client"

import { useSyncExternalStore } from "react"

const SAFE_BOUNDS_SELECTOR = '[data-slot="app-safe-bounds"]'

const listeners = new Set<() => void>()
let cachedElement: HTMLElement | null = null
let cachedRect: DOMRect | undefined
let resizeObserver: ResizeObserver | null = null
let attached = false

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

function attachListeners() {
  if (attached || typeof window === "undefined") return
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
  if (!element || !element.isConnected || cachedRect === undefined) {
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
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  const wasAttached = attached
  attachListeners()
  if (wasAttached && (!cachedElement || !cachedElement.isConnected || cachedRect === undefined)) {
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
    if (!cachedElement || !cachedElement.isConnected) {
      return measureAndUpdate(false)
    }
    return cachedRect
  }
  if (typeof document === "undefined") return undefined
  if (cachedElement && cachedElement.isConnected && cachedRect !== undefined) {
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
