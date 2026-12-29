"use client"

import { useLayoutEffect, type RefObject } from "react"
import type { Breakpoint } from "@/hooks/use-mobile"

const COARSE_HIT_PADDING = 24

type CachedRect = {
  left: number
  right: number
  top: number
  bottom: number
}

export function useDesktopSidebarResizeHandle({
  focused,
  breakpoint,
  resizeHandleRef,
  shellBodyRef,
  persistDoubleClickReset,
  setDesktopSidebarResizing,
}: {
  focused: boolean
  breakpoint: Breakpoint
  resizeHandleRef: RefObject<HTMLDivElement | null>
  shellBodyRef: RefObject<HTMLDivElement | null>
  persistDoubleClickReset: () => void
  setDesktopSidebarResizing: (resizing: boolean) => void
}) {
  useLayoutEffect(() => {
    if (focused) return
    let cachedHandleRect: CachedRect | null = null

    const cacheRect = (rect: DOMRect) => {
      if (rect.height > 0) {
        cachedHandleRect = {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
        }
      }
    }

    const invalidateHandleRect = () => {
      cachedHandleRect = null
    }

    const isNearResizeHandle = (
      handle: HTMLElement,
      clientX: number,
      clientY: number,
      hitPadding: number,
    ): boolean => {
      if (cachedHandleRect !== null) {
        const coarsePad = Math.max(hitPadding, COARSE_HIT_PADDING)
        if (
          clientX < cachedHandleRect.left - coarsePad
          || clientX > cachedHandleRect.right + coarsePad
          || clientY < cachedHandleRect.top
          || clientY > cachedHandleRect.bottom
        ) {
          return false
        }
      }
      const rect = handle.getBoundingClientRect()
      cacheRect(rect)
      return rect.height > 0
        && clientX >= rect.left - hitPadding
        && clientX <= rect.right + hitPadding
        && clientY >= rect.top
        && clientY <= rect.bottom
    }

    window.addEventListener("resize", invalidateHandleRect)
    const resizeObserver = typeof ResizeObserver === "function"
      ? new ResizeObserver(invalidateHandleRect)
      : null
    if (resizeObserver && resizeHandleRef.current) resizeObserver.observe(resizeHandleRef.current)
    if (resizeObserver && shellBodyRef.current) resizeObserver.observe(shellBodyRef.current)

    const onDoubleClick = (event: MouseEvent) => {
      const resizeHandle = resizeHandleRef.current
      if (!resizeHandle) return
      const target = event.target
      if (target instanceof Node && resizeHandle.contains(target)) {
        persistDoubleClickReset()
        invalidateHandleRect()
        return
      }
      if (
        target instanceof Node
        && shellBodyRef.current?.contains(target)
        && isNearResizeHandle(resizeHandle, event.clientX, event.clientY, 10)
      ) {
        persistDoubleClickReset()
        invalidateHandleRect()
      }
    }
    document.addEventListener("dblclick", onDoubleClick, true)

    const cleanupBase = () => {
      window.removeEventListener("resize", invalidateHandleRect)
      resizeObserver?.disconnect()
      document.removeEventListener("dblclick", onDoubleClick, true)
    }

    const resizeHandle = breakpoint === "desktop" ? resizeHandleRef.current : null
    if (!resizeHandle) return cleanupBase

    let keyTimer: number | null = null
    const endResize = () => {
      if (keyTimer !== null) {
        clearTimeout(keyTimer)
        keyTimer = null
      }
      setDesktopSidebarResizing(false)
      invalidateHandleRect()
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      let hit = target instanceof Node && resizeHandle.contains(target)
      if (!hit && target instanceof Node && shellBodyRef.current?.contains(target)) {
        const hitPadding = event.pointerType === "touch" ? 16 : 6
        hit = isNearResizeHandle(resizeHandle, event.clientX, event.clientY, hitPadding)
      }
      if (!hit) return
      setDesktopSidebarResizing(true)
      window.addEventListener("pointerup", endResize, { once: true })
      window.addEventListener("pointercancel", endResize, { once: true })
      window.addEventListener("blur", endResize, { once: true })
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "ArrowLeft"
        || event.key === "ArrowRight"
        || event.key === "Home"
        || event.key === "End"
      ) {
        setDesktopSidebarResizing(true)
        if (keyTimer !== null) clearTimeout(keyTimer)
        keyTimer = window.setTimeout(endResize, 150)
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    resizeHandle.addEventListener("keydown", onKeyDown, true)
    resizeHandle.addEventListener("blur", endResize)
    return () => {
      cleanupBase()
      if (keyTimer !== null) clearTimeout(keyTimer)
      document.removeEventListener("pointerdown", onPointerDown, true)
      resizeHandle.removeEventListener("keydown", onKeyDown, true)
      resizeHandle.removeEventListener("blur", endResize)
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
  ])
}
