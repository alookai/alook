"use client"

import { useEffect } from "react"
import { useDragDropManager } from "react-dnd"

export function useDndCancellation(onCancel: () => void) {
  const manager = useDragDropManager()
  useEffect(() => {
    const cancel = () => {
      if (!manager.getMonitor().isDragging()) return
      onCancel()
      manager.getActions().endDrag()
    }
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") cancel() }
    const visibility = () => { if (document.hidden) cancel() }
    window.addEventListener("keydown", key, true)
    window.addEventListener("blur", cancel)
    window.addEventListener("touchcancel", cancel)
    document.addEventListener("visibilitychange", visibility)
    return () => {
      window.removeEventListener("keydown", key, true)
      window.removeEventListener("blur", cancel)
      window.removeEventListener("touchcancel", cancel)
      document.removeEventListener("visibilitychange", visibility)
    }
  }, [manager, onCancel])
}
