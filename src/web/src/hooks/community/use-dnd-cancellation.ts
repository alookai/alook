"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react"
import { useDragDropManager } from "react-dnd"
import { isImeConfirming } from "@/lib/ime"
import { subscribeCommunityApplicationLocation } from "@/lib/community/navigation/application-location"

export function useOnDemandDropBinders(itemType: string) {
  const manager = useDragDropManager()
  const bindersRef = useRef(new Set<(connected: boolean) => void>())
  const connectedRef = useRef(false)
  const localActiveRef = useRef(false)

  const syncConnected = useCallback((connected: boolean) => {
    if (connectedRef.current === connected) return
    connectedRef.current = connected
    for (const bind of bindersRef.current) bind(connected)
  }, [])

  const isActive = useCallback(() => {
    const monitor = manager.getMonitor()
    return localActiveRef.current || (monitor.isDragging() && monitor.getItemType() === itemType)
  }, [itemType, manager])

  const setActive = useCallback((active: boolean) => {
    localActiveRef.current = active
    const monitor = manager.getMonitor()
    syncConnected(active || (monitor.isDragging() && monitor.getItemType() === itemType))
  }, [itemType, manager, syncConnected])

  const registerDropBinder = useCallback((bind: (connected: boolean) => void) => {
    bindersRef.current.add(bind)
    if (isActive()) bind(true)
    return () => {
      bindersRef.current.delete(bind)
      bind(false)
    }
  }, [isActive])

  useLayoutEffect(() => {
    const monitor = manager.getMonitor()
    const sync = () => {
      syncConnected(localActiveRef.current || (monitor.isDragging() && monitor.getItemType() === itemType))
    }
    sync()
    const unsubscribe = monitor.subscribeToStateChange(sync)
    return () => {
      unsubscribe()
      localActiveRef.current = false
      syncConnected(false)
    }
  }, [itemType, manager, syncConnected])

  return useMemo(
    () => ({ isActive, setActive, registerDropBinder }),
    [isActive, registerDropBinder, setActive],
  )
}

export function useDndCancellation(onCancel: () => void, resetKey?: string) {
  const manager = useDragDropManager()
  useLayoutEffect(() => {
    if (resetKey === undefined) return
    if (!manager.getMonitor().isDragging()) return
    onCancel()
    manager.getActions().endDrag()
  }, [manager, onCancel, resetKey])
  useEffect(() => {
    const monitor = manager.getMonitor()
    const cancel = () => {
      if (!monitor.isDragging()) return
      onCancel()
      manager.getActions().endDrag()
    }
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && !isImeConfirming(event)) cancel() }
    const visibility = () => { if (document.hidden) cancel() }
    let cleanupActiveDrag: (() => void) | null = null
    const syncDragListeners = () => {
      const dragging = monitor.isDragging()
      if (dragging && !cleanupActiveDrag) {
        const unsubscribeLocation = subscribeCommunityApplicationLocation(cancel)
        window.addEventListener("keydown", key, true)
        window.addEventListener("blur", cancel)
        window.addEventListener("touchcancel", cancel)
        document.addEventListener("visibilitychange", visibility)
        cleanupActiveDrag = () => {
          unsubscribeLocation()
          window.removeEventListener("keydown", key, true)
          window.removeEventListener("blur", cancel)
          window.removeEventListener("touchcancel", cancel)
          document.removeEventListener("visibilitychange", visibility)
        }
      } else if (!dragging && cleanupActiveDrag) {
        cleanupActiveDrag()
        cleanupActiveDrag = null
      }
    }
    syncDragListeners()
    const unsubscribeMonitor = monitor.subscribeToStateChange(syncDragListeners)
    return () => {
      unsubscribeMonitor()
      cleanupActiveDrag?.()
      cleanupActiveDrag = null
    }
  }, [manager, onCancel])
}
