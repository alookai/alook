"use client"

import { useEffect } from "react"
import type { DesktopChromePlatform } from "@/lib/desktop-chrome/types"
import { isImeConfirming } from "@/lib/ime"

const BLOCKING_MODAL_SELECTOR = '[role="dialog"], [role="alertdialog"]'
const LINUX_CLOSE_TAB_DEDUP_MS = 150

export type DesktopCloseTabSource = "native" | "keydown"

export function createDesktopCloseTabDeduper(
  platform: DesktopChromePlatform,
  now: () => number = () => Date.now(),
): (source: DesktopCloseTabSource) => boolean {
  let last: { source: DesktopCloseTabSource; at: number } | null = null
  return (source) => {
    if (platform !== "linux") return true
    const current = now()
    if (last && last.source !== source && current - last.at <= LINUX_CLOSE_TAB_DEDUP_MS) {
      last = null
      return false
    }
    last = { source, at: current }
    return true
  }
}

export function hasOpenBlockingModal(): boolean {
  if (typeof document === "undefined") return false
  return document.querySelector(BLOCKING_MODAL_SELECTOR) !== null
}

export type DesktopTabShortcutHandlers = {
  onNewTab: () => void
  onCloseTab: () => void
  onReopenClosedTab: () => void
  onActivateIndex: (indexOneBased: number) => void
  onCycleTab: (direction: 1 | -1) => void
}

export function useDesktopTabShortcuts({
  enabled,
  platform,
  handlers,
}: {
  enabled: boolean
  platform: DesktopChromePlatform
  handlers: DesktopTabShortcutHandlers
}): void {
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return
    const isMac = platform === "macos"

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeConfirming(event)) return
      if (event.altKey) return
      if (hasOpenBlockingModal()) return

      // Ctrl+Tab / Ctrl+Shift+Tab cycle tabs across all 3 desktop platforms.
      if (event.key === "Tab" && event.ctrlKey && !event.metaKey) {
        event.preventDefault()
        handlers.onCycleTab(event.shiftKey ? -1 : 1)
        return
      }

      // Platform-accurate primary modifier: Meta on macOS (preserves Ctrl+T/Ctrl+W text editing), Ctrl on Win/Linux.
      const primaryMod = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey
      if (!primaryMod) return

      const lowerKey = event.key.toLowerCase()

      if (lowerKey === "t" && event.shiftKey) {
        if (event.repeat) return
        event.preventDefault()
        handlers.onReopenClosedTab()
        return
      }

      if (lowerKey === "t" && !event.shiftKey) {
        if (event.repeat) return
        event.preventDefault()
        handlers.onNewTab()
        return
      }

      if (lowerKey === "w" && !event.shiftKey) {
        if (event.repeat) return
        event.preventDefault()
        handlers.onCloseTab()
        return
      }

      if (!event.shiftKey && event.key.length === 1 && event.key >= "1" && event.key <= "9") {
        event.preventDefault()
        handlers.onActivateIndex(Number(event.key))
      }
    }

    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [enabled, handlers, platform])
}
