"use client"

import { useEffect, useSyncExternalStore } from "react"
import {
  getSharedDesktopWindowChromeAdapter,
  NONE_DESKTOP_CHROME_SNAPSHOT,
} from "@/lib/desktop-chrome/tauri-chrome-adapter"
import type { DesktopChromeSnapshot, DesktopWindowChromeAdapter } from "@/lib/desktop-chrome/types"

const DESKTOP_TAB_CHROME_ATTR = "data-alook-desktop-tab-chrome"
const DESKTOP_CHROME_SURFACE_ATTR = "data-alook-desktop-chrome-surface"
const DESKTOP_CHROME_TOP_VAR = "--app-desktop-chrome-top"

type DesktopChromeSurface = "frameless" | "native-strip"

const serverSnapshot = (): DesktopChromeSnapshot => NONE_DESKTOP_CHROME_SNAPSHOT

function computeDesktopChromeTopCss(snapshot: DesktopChromeSnapshot): string {
  if (snapshot.chromeMode === "none" || snapshot.insets.height <= 0) {
    return ""
  }
  return `${snapshot.insets.height}px`
}

function computeDesktopChromeSurface(snapshot: DesktopChromeSnapshot): DesktopChromeSurface | "" {
  if (snapshot.chromeMode === "none") return ""
  return snapshot.chromeMode === "native-frame-strip" ? "native-strip" : "frameless"
}

export function useDesktopWindowChrome(
  adapterOverride?: DesktopWindowChromeAdapter,
  options?: { ownTabChrome?: boolean },
): {
  chrome: DesktopChromeSnapshot
  adapter: DesktopWindowChromeAdapter
} {
  const adapter = adapterOverride ?? getSharedDesktopWindowChromeAdapter()
  const chrome = useSyncExternalStore(
    adapter.subscribe,
    adapter.getSnapshot,
    serverSnapshot,
  )
  const ownTabChrome = options?.ownTabChrome === true
  const active = chrome.chromeMode !== "none"
  const nextSurface = active ? computeDesktopChromeSurface(chrome) : ""
  const nextTop = active ? computeDesktopChromeTopCss(chrome) : ""

  useEffect(() => {
    if (!ownTabChrome || typeof document === "undefined") return
    const root = document.documentElement

    if (active) {
      if (root.getAttribute(DESKTOP_TAB_CHROME_ATTR) !== "active") {
        root.setAttribute(DESKTOP_TAB_CHROME_ATTR, "active")
      }
    } else if (root.hasAttribute(DESKTOP_TAB_CHROME_ATTR)) {
      root.removeAttribute(DESKTOP_TAB_CHROME_ATTR)
    }

    const previousSurface = root.getAttribute(DESKTOP_CHROME_SURFACE_ATTR) ?? ""
    if (nextSurface) {
      if (previousSurface !== nextSurface) {
        root.setAttribute(DESKTOP_CHROME_SURFACE_ATTR, nextSurface)
      }
    } else if (previousSurface) {
      root.removeAttribute(DESKTOP_CHROME_SURFACE_ATTR)
    }

    const previousTop = root.style.getPropertyValue(DESKTOP_CHROME_TOP_VAR)
    if (nextTop) {
      if (previousTop !== nextTop) {
        root.style.setProperty(DESKTOP_CHROME_TOP_VAR, nextTop)
      }
    } else if (previousTop) {
      root.style.removeProperty(DESKTOP_CHROME_TOP_VAR)
    }

    if (previousTop !== nextTop || previousSurface !== nextSurface) {
      window.dispatchEvent(new Event("alook:geometry-change"))
    }
  }, [active, nextSurface, nextTop, ownTabChrome])

  useEffect(() => {
    if (!ownTabChrome || typeof document === "undefined") return
    const root = document.documentElement
    return () => {
      const hadSurface = root.hasAttribute(DESKTOP_CHROME_SURFACE_ATTR)
      const hadTop = Boolean(root.style.getPropertyValue(DESKTOP_CHROME_TOP_VAR))
      root.removeAttribute(DESKTOP_TAB_CHROME_ATTR)
      if (hadSurface) {
        root.removeAttribute(DESKTOP_CHROME_SURFACE_ATTR)
      }
      if (hadTop) {
        root.style.removeProperty(DESKTOP_CHROME_TOP_VAR)
      }
      if (hadTop || hadSurface) {
        window.dispatchEvent(new Event("alook:geometry-change"))
      }
    }
  }, [ownTabChrome])

  return { chrome, adapter }
}
