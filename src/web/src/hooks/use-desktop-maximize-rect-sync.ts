"use client"

import { useEffect, type RefObject } from "react"
import type { DesktopMaximizeButtonRect } from "@/lib/desktop-chrome/types"
import { THEME_PORTAL_HOST_ATTR } from "@/lib/theme/registry-core"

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

const PORTAL_HOST_SELECTOR = `[${THEME_PORTAL_HOST_ATTR}]`
const PORTAL_HOST_OBSERVER_OPTIONS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["data-open", "role"],
}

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

    const cancelScheduledSync = () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId)
      }
      rafId = null
    }

    const onResize = () => {
      cancelScheduledSync()
      sync(true)
    }
    const onOverlayMutation = () => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        sync(false)
      })
    }

    sync(true)

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined" && buttonRef.current) {
      resizeObserver = new ResizeObserver(onResize)
      resizeObserver.observe(buttonRef.current)
    }

    // Observe direct document.body children (top-layer portals + portal hosts)
    // and attach scoped observers only to real theme portal host nodes
    // so chat/IME/streaming mutations in the app subtree never trigger sync.
    let bodyObserver: MutationObserver | null = null
    const portalHostObservers = new Map<Element, MutationObserver>()
    const syncPortalHostObservers = () => {
      if (typeof MutationObserver === "undefined") return
      const liveHosts = new Set(document.querySelectorAll(PORTAL_HOST_SELECTOR))
      for (const [host, observer] of portalHostObservers) {
        if (!liveHosts.has(host) || !host.isConnected) {
          observer.disconnect()
          portalHostObservers.delete(host)
        }
      }
      for (const host of liveHosts) {
        if (portalHostObservers.has(host)) continue
        const observer = new MutationObserver(onOverlayMutation)
        observer.observe(host, PORTAL_HOST_OBSERVER_OPTIONS)
        portalHostObservers.set(host, observer)
      }
    }
    if (typeof MutationObserver !== "undefined" && document.body) {
      syncPortalHostObservers()
      bodyObserver = new MutationObserver(() => {
        syncPortalHostObservers()
        onOverlayMutation()
      })
      bodyObserver.observe(document.body, { childList: true, subtree: false })
    }

    window.addEventListener("resize", onResize)
    window.addEventListener("alook:geometry-change", onResize)

    return () => {
      cancelScheduledSync()
      resizeObserver?.disconnect()
      bodyObserver?.disconnect()
      for (const observer of portalHostObservers.values()) observer.disconnect()
      portalHostObservers.clear()
      window.removeEventListener("resize", onResize)
      window.removeEventListener("alook:geometry-change", onResize)
      reportRect(null)
    }
  }, [buttonRef, enabled, reportRect])
}
