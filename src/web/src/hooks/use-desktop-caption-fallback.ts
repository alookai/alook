"use client"

import { useSyncExternalStore } from "react"
import {
  getSharedDesktopWindowChromeAdapter,
  isWindowsDesktopTauri,
  NONE_DESKTOP_CHROME_SNAPSHOT,
} from "@/lib/desktop-chrome/tauri-chrome-adapter"
import type { DesktopChromeSnapshot, DesktopWindowActions } from "@/lib/desktop-chrome/types"

const TAB_CHROME_ATTR = "data-alook-desktop-tab-chrome"

const noopSubscribe = () => () => {}
const falseSnapshot = () => false
const noneChromeSnapshot = (): DesktopChromeSnapshot => NONE_DESKTOP_CHROME_SNAPSHOT

function readTabChromeActive(): boolean {
  if (typeof document === "undefined") return false
  return document.documentElement.getAttribute(TAB_CHROME_ATTR) === "active"
}

function subscribeTabChromeActive(callback: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {}
  const observer = new MutationObserver(callback)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [TAB_CHROME_ATTR],
  })
  return () => observer.disconnect()
}

export function useDesktopCaptionFallback(): {
  active: boolean
  chrome: DesktopChromeSnapshot
  windowActions: DesktopWindowActions
} {
  const windowsDesktop = typeof window !== "undefined" && isWindowsDesktopTauri()
  const adapter = getSharedDesktopWindowChromeAdapter()
  const chrome = useSyncExternalStore(
    windowsDesktop ? adapter.subscribe : noopSubscribe,
    windowsDesktop ? adapter.getSnapshot : noneChromeSnapshot,
    noneChromeSnapshot,
  )
  const tabChromeActive = useSyncExternalStore(
    windowsDesktop ? subscribeTabChromeActive : noopSubscribe,
    windowsDesktop ? readTabChromeActive : falseSnapshot,
    falseSnapshot,
  )

  return {
    active: windowsDesktop && chrome.chromeMode === "integrated-right-controls" && !tabChromeActive,
    chrome,
    windowActions: adapter.windowActions,
  }
}
