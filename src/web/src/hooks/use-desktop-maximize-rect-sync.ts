"use client"

import { useEffect, type RefObject } from "react"
import type { DesktopMaximizeButtonRect } from "@/lib/desktop-chrome/types"

const TOP_LAYER_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="popover-content"][data-open]',
  '[data-slot="dropdown-menu-content"][data-open]',
  '[data-slot="context-menu-content"][data-open]',
  '[data-slot="select-content"][data-open]',
  '[data-slot="sheet-content"][data-open]',
].join(", ")

function hasOpenTopLayerOverlay(): boolean {
  if (typeof document === "undefined") return false
  return document.querySelector(TOP_LAYER_OVERLAY_SELECTOR) !== null
}

export function useDesktopMaximizeRectSync({
  enabled,
  buttonRef,
  reportRect,
}: {
  enabled: boolean
  buttonRef: RefObject<HTMLElement | null>
  reportRect: (rect: DesktopMaximizeButtonRect | null) => void
}): void {
  useEffect(() => {
    if (!enabled) {
      reportRect(null)
      return
    }
    if (typeof window === "undefined" || typeof document === "undefined") return

    let rafId: number | null = null
    let lastOverlayOpen: boolean | null = null
    let lastReportedRect: DesktopMaximizeButtonRect | null = null

    const sync = (forceMeasure = false) => {
      const overlayOpen = hasOpenTopLayerOverlay()
      if (overlayOpen) {
        lastOverlayOpen = true
        lastReportedRect = null
        reportRect(null)
        return
      }
      if (!forceMeasure && lastOverlayOpen === false && lastReportedRect !== null) {
        return
      }
      lastOverlayOpen = false
      const element = buttonRef.current
      if (!element || !element.isConnected) {
        lastReportedRect = null
        reportRect(null)
        return
      }
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) {
        lastReportedRect = null
        reportRect(null)
        return
      }
      lastReportedRect = {
        x: Math.round(rect.left * 100) / 100,
        y: Math.round(rect.top * 100) / 100,
        width: Math.round(rect.width * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
      }
      reportRect(lastReportedRect)
    }

    let pendingForceMeasure = false
    const scheduleSync = (forceMeasure = false) => {
      if (forceMeasure) pendingForceMeasure = true
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        const measure = pendingForceMeasure
        pendingForceMeasure = false
        sync(measure)
      })
    }

    sync(true)

    const onResize = () => scheduleSync(true)
    const onOverlayMutation = () => scheduleSync(false)

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined" && buttonRef.current) {
      resizeObserver = new ResizeObserver(onResize)
      resizeObserver.observe(buttonRef.current)
    }

    // Observe only direct body children (top-layer portals) so chat/IME/streaming
    // mutations inside the app subtree never trigger sync or forced reflow.
    let mutationObserver: MutationObserver | null = null
    if (typeof MutationObserver !== "undefined" && document.body) {
      mutationObserver = new MutationObserver(onOverlayMutation)
      mutationObserver.observe(document.body, { childList: true, subtree: false })
    }

    window.addEventListener("resize", onResize)
    window.addEventListener("alook:geometry-change", onResize)

    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId)
      }
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      window.removeEventListener("resize", onResize)
      window.removeEventListener("alook:geometry-change", onResize)
      reportRect(null)
    }
  }, [buttonRef, enabled, reportRect])
}
