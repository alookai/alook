"use client"

import { useEffect } from "react"

const quickSwitcherOpenListeners = new Set<() => void>()

export function openQuickSwitcher(): void {
  for (const listener of quickSwitcherOpenListeners) {
    listener()
  }
}

export function useQuickSwitcherShortcut(
  enabled: boolean,
  onToggle: () => void,
  onOpen?: () => void,
): void {
  useEffect(() => {
    if (!enabled) return
    const handleOpen = onOpen ?? onToggle
    quickSwitcherOpenListeners.add(handleOpen)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.shiftKey) return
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
