"use client"

import { useEffect, useSyncExternalStore } from "react"
import {
  getSharedDesktopWindowChromeAdapter,
  NONE_DESKTOP_CHROME_SNAPSHOT,
} from "@/lib/desktop-chrome/tauri-chrome-adapter"
import type { DesktopChromeSnapshot, DesktopWindowChromeAdapter } from "@/lib/desktop-chrome/types"

const DESKTOP_TAB_CHROME_ATTR = "data-alook-desktop-tab-chrome"
const DESKTOP_CHROME_TOP_VAR = "--app-desktop-chrome-top"

const serverSnapshot = (): DesktopChromeSnapshot => NONE_DESKTOP_CHROME_SNAPSHOT

function computeDesktopChromeTopCss(snapshot: DesktopChromeSnapshot): string {
  if (snapshot.chromeMode === "none" || snapshot.insets.height <= 0) {
    return ""
  }
  return `${snapshot.insets.height}px`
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

    const previousTop = root.style.getPropertyValue(DESKTOP_CHROME_TOP_VAR)
    if (nextTop) {
      if (previousTop !== nextTop) {
        root.style.setProperty(DESKTOP_CHROME_TOP_VAR, nextTop)
      }
    } else if (previousTop) {
      root.style.removeProperty(DESKTOP_CHROME_TOP_VAR)
    }

    if (previousTop !== nextTop) {
      window.dispatchEvent(new Event("alook:geometry-change"))
    }
  }, [active, nextTop, ownTabChrome])

  useEffect(() => {
    if (!ownTabChrome || typeof document === "undefined") return
    const root = document.documentElement
    return () => {
      root.removeAttribute(DESKTOP_TAB_CHROME_ATTR)
      if (root.style.getPropertyValue(DESKTOP_CHROME_TOP_VAR)) {
        root.style.removeProperty(DESKTOP_CHROME_TOP_VAR)
        window.dispatchEvent(new Event("alook:geometry-change"))
      }
    }
  }, [ownTabChrome])

  return { chrome, adapter }
}
