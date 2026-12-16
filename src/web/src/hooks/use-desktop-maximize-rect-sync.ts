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

    const sync = () => {
      if (hasOpenTopLayerOverlay()) {
        reportRect(null)
        return
      }
      const element = buttonRef.current
      if (!element || !element.isConnected) {
        reportRect(null)
        return
      }
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) {
        reportRect(null)
        return
      }
      reportRect({
        x: Math.round(rect.left * 100) / 100,
        y: Math.round(rect.top * 100) / 100,
        width: Math.round(rect.width * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
      })
    }

    sync()

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined" && buttonRef.current) {
      resizeObserver = new ResizeObserver(sync)
      resizeObserver.observe(buttonRef.current)
    }

    let mutationObserver: MutationObserver | null = null
    if (typeof MutationObserver !== "undefined" && document.body) {
      mutationObserver = new MutationObserver(sync)
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-open", "role"],
      })
    }

    window.addEventListener("resize", sync)
    window.addEventListener("alook:geometry-change", sync)

    return () => {
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      window.removeEventListener("resize", sync)
      window.removeEventListener("alook:geometry-change", sync)
      reportRect(null)
    }
  }, [buttonRef, enabled, reportRect])
}
