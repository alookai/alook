import { useEffect, useState } from "react"
import { THEME_PACK_CHANGE_EVENT } from "@/lib/theme/registry-core"
import { useThemePack } from "@/lib/theme/theme-context"

const SHARE_IMAGE_PRERENDER_DELAY_MS = 240
const SHARE_IMAGE_PRERENDER_IDLE_TIMEOUT_MS = 1_000
const THEME_ROOT_ATTRIBUTES = [
  "class",
  "data-theme-pack",
  "data-theme-mode",
  "data-alook-style",
  "data-text-scale",
] as const

type IdleWindow = Window & {
  requestIdleCallback?: (callback: IdleRequestCallback, options?: IdleRequestOptions) => number
  cancelIdleCallback?: (id: number) => void
}

function readDocumentThemeSignature(): string {
  if (typeof document === "undefined") return ""
  const root = document.documentElement
  return [
    root.className,
    root.getAttribute("data-theme-pack") ?? "",
    root.getAttribute("data-theme-mode") ?? "",
    root.getAttribute("data-alook-style") ?? "",
    root.getAttribute("data-text-scale") ?? "",
    root.getAttribute("style") ?? "",
  ].join("|")
}

export function useShareImageThemeSignature(active: boolean): string {
  const { activePackId, effectiveMode } = useThemePack()
  const [domSignature, setDomSignature] = useState(readDocumentThemeSignature)

  useEffect(() => {
    if (!active || typeof document === "undefined") return
    const sync = () => {
      const next = readDocumentThemeSignature()
      setDomSignature((prev) => (prev === next ? prev : next))
    }
    sync()
    window.addEventListener(THEME_PACK_CHANGE_EVENT, sync)
    const observer = typeof MutationObserver === "function" ? new MutationObserver(sync) : null
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [...THEME_ROOT_ATTRIBUTES],
    })
    return () => {
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, sync)
      observer?.disconnect()
    }
  }, [active])

  return `${activePackId}:${effectiveMode}:${domSignature}`
}

export type ShareImagePrerenderOptions = Readonly<{
  active: boolean
  paused: boolean
  resetKey: string
  delayMs?: number
}>

export function useShareImagePrerender({
  active,
  paused,
  resetKey,
  delayMs = SHARE_IMAGE_PRERENDER_DELAY_MS,
}: ShareImagePrerenderOptions): boolean {
  const [settledKey, setSettledKey] = useState<string | null>(null)
  const enabled = active && settledKey === resetKey

  useEffect(() => {
    if (!active || paused || enabled) return
    let cancelled = false
    let idleId: number | null = null
    const win = window as IdleWindow
    const timerId = window.setTimeout(() => {
      if (cancelled) return
      if (typeof win.requestIdleCallback === "function") {
        idleId = win.requestIdleCallback(
          () => {
            if (!cancelled) setSettledKey(resetKey)
          },
          { timeout: SHARE_IMAGE_PRERENDER_IDLE_TIMEOUT_MS },
        )
      } else {
        setSettledKey(resetKey)
      }
    }, delayMs)
    return () => {
      cancelled = true
      window.clearTimeout(timerId)
      if (idleId !== null && typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleId)
      }
    }
  }, [active, delayMs, enabled, paused, resetKey])

  return enabled
}
