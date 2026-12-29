"use client"

import { useEffect, useLayoutEffect } from "react"
import { useDragDropManager } from "react-dnd"
import { isImeConfirming } from "@/lib/ime"
import { subscribeCommunityApplicationLocation } from "@/lib/community/navigation/application-location"

export function useDndCancellation(onCancel: () => void, resetKey?: string) {
  const manager = useDragDropManager()
  useLayoutEffect(() => {
    if (resetKey === undefined) return
    if (!manager.getMonitor().isDragging()) return
    onCancel()
    manager.getActions().endDrag()
  }, [manager, onCancel, resetKey])
  useEffect(() => {
    const cancel = () => {
      if (!manager.getMonitor().isDragging()) return
      onCancel()
      manager.getActions().endDrag()
    }
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && !isImeConfirming(event)) cancel() }
    const visibility = () => { if (document.hidden) cancel() }
    const unsubscribeLocation = subscribeCommunityApplicationLocation(cancel)
    window.addEventListener("keydown", key, true)
    window.addEventListener("blur", cancel)
    window.addEventListener("touchcancel", cancel)
    document.addEventListener("visibilitychange", visibility)
    return () => {
      unsubscribeLocation()
      window.removeEventListener("keydown", key, true)
      window.removeEventListener("blur", cancel)
      window.removeEventListener("touchcancel", cancel)
      document.removeEventListener("visibilitychange", visibility)
    }
  }, [manager, onCancel])
}
