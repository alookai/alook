"use client"

import { useEffect } from "react"
import { isImeConfirming } from "@/lib/ime"

export type QuickSwitcherOpenOptions = {
  openInNewTab?: boolean
}

const quickSwitcherOpenListeners = new Set<(options?: QuickSwitcherOpenOptions) => void>()

export function openQuickSwitcher(): void {
  for (const listener of quickSwitcherOpenListeners) {
    listener()
  }
}

export function openQuickSwitcherForNewTab(): void {
  for (const listener of quickSwitcherOpenListeners) {
    listener({ openInNewTab: true })
  }
}

export function useQuickSwitcherShortcut(
  enabled: boolean,
  onToggle: () => void,
  onOpen?: (options?: QuickSwitcherOpenOptions) => void,
): void {
  useEffect(() => {
    if (!enabled) return
    const handleOpen = onOpen ?? (() => onToggle())
    quickSwitcherOpenListeners.add(handleOpen)
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeConfirming(event) || event.altKey || event.shiftKey) return
      if (!(event.metaKey || event.ctrlKey)) return
      if (event.key.toLowerCase() !== "k") return
      event.preventDefault()
      onToggle()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => {
      quickSwitcherOpenListeners.delete(handleOpen)
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [enabled, onOpen, onToggle])
}
