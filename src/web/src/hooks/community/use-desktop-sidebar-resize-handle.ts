"use client"

import { useLayoutEffect, type RefObject } from "react"
import type { Breakpoint } from "@/hooks/use-mobile"

const COARSE_HIT_PADDING = 24

export function useDesktopSidebarResizeHandle({
  focused,
  breakpoint,
  resizeHandleRef,
  sidebarPanelRef,
  shellBodyRef,
  persistDoubleClickReset,
  setDesktopSidebarResizing,
}: {
  focused: boolean
  breakpoint: Breakpoint
  resizeHandleRef: RefObject<HTMLDivElement | null>
  sidebarPanelRef: RefObject<HTMLDivElement | null>
  shellBodyRef: RefObject<HTMLDivElement | null>
  persistDoubleClickReset: () => void
  setDesktopSidebarResizing: (resizing: boolean) => void
}) {
  useLayoutEffect(() => {
    if (focused) return
    let cachedRect: DOMRect | null = null
    const invalidate = () => {
      cachedRect = null
    }
    const isNearHandle = (handle: HTMLElement, x: number, y: number, pad: number): boolean => {
      if (cachedRect !== null) {
        const coarse = Math.max(pad, COARSE_HIT_PADDING)
        if (
          x < cachedRect.left - coarse
          || x > cachedRect.right + coarse
          || y < cachedRect.top
          || y > cachedRect.bottom
        ) {
          return false
        }
      }
      const rect = handle.getBoundingClientRect()
      if (rect.height > 0) cachedRect = rect
      return rect.height > 0 && x >= rect.left - pad && x <= rect.right + pad && y >= rect.top && y <= rect.bottom
    }

    window.addEventListener("resize", invalidate)
    const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(invalidate) : null
    if (resizeObserver && sidebarPanelRef.current) resizeObserver.observe(sidebarPanelRef.current)
    if (resizeObserver && shellBodyRef.current) resizeObserver.observe(shellBodyRef.current)

    const onDoubleClick = (event: MouseEvent) => {
      const handle = resizeHandleRef.current
      const target = event.target
      if (!handle || !(target instanceof Node)) return
      const hit = handle.contains(target)
        || (shellBodyRef.current?.contains(target) && isNearHandle(handle, event.clientX, event.clientY, 10))
      if (!hit) return
      persistDoubleClickReset()
      invalidate()
    }
    document.addEventListener("dblclick", onDoubleClick, true)

    const cleanupBase = () => {
      window.removeEventListener("resize", invalidate)
      resizeObserver?.disconnect()
      document.removeEventListener("dblclick", onDoubleClick, true)
    }
    const handle = breakpoint === "desktop" ? resizeHandleRef.current : null
    if (!handle) return cleanupBase

    let keyTimer: number | null = null
    const endResize = () => {
      if (keyTimer !== null) {
        clearTimeout(keyTimer)
        keyTimer = null
      }
      setDesktopSidebarResizing(false)
      invalidate()
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      const pad = event.pointerType === "touch" ? 16 : 6
      const hit = handle.contains(target)
        || (shellBodyRef.current?.contains(target) && isNearHandle(handle, event.clientX, event.clientY, pad))
      if (!hit) return
      setDesktopSidebarResizing(true)
      window.addEventListener("pointerup", endResize, { once: true })
      window.addEventListener("pointercancel", endResize, { once: true })
      window.addEventListener("blur", endResize, { once: true })
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") {
        return
      }
      setDesktopSidebarResizing(true)
      if (keyTimer !== null) clearTimeout(keyTimer)
      keyTimer = window.setTimeout(endResize, 150)
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    handle.addEventListener("keydown", onKeyDown, true)
    handle.addEventListener("blur", endResize)
    return () => {
      cleanupBase()
      if (keyTimer !== null) clearTimeout(keyTimer)
      document.removeEventListener("pointerdown", onPointerDown, true)
      handle.removeEventListener("keydown", onKeyDown, true)
      handle.removeEventListener("blur", endResize)
      window.removeEventListener("pointerup", endResize)
      window.removeEventListener("pointercancel", endResize)
      window.removeEventListener("blur", endResize)
      setDesktopSidebarResizing(false)
    }
  }, [
    breakpoint,
    focused,
    persistDoubleClickReset,
    resizeHandleRef,
    setDesktopSidebarResizing,
    shellBodyRef,
    sidebarPanelRef,
  ])
}
