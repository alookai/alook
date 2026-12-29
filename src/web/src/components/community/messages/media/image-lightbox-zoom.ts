"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useCallback, useEffect, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"

export type ImageView = { scale: number; x: number; y: number }
type Point = { x: number; y: number }
const FIT_VIEW: ImageView = { scale: 1, x: 0, y: 0 }
const TOUCH_DRAG_DEADZONE_PX = 6

function zoomAt(view: ImageView, scale: number, point: Point): ImageView {
  if (!Number.isFinite(scale) || scale <= 0) return view
  const ratio = scale / view.scale
  return {
    scale,
    x: point.x - (point.x - view.x) * ratio,
    y: point.y - (point.y - view.y) * ratio,
  }
}

function midpoint(points: Point[]): Point {
  return points.length === 1 ? points[0] : {
    x: (points[0].x + points[1].x) / 2,
    y: (points[0].y + points[1].y) / 2,
  }
}

function distance(points: Point[]): number {
  return Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y)
}

export function useImageLightboxZoom(
  enabled: boolean,
  options?: {
    disableFitTouchPan?: boolean
    onInteractionReset?: () => void
  },
) {
  const frameRef = useRef<HTMLDivElement>(null)
  const pointers = useRef(new Map<number, Point>())
  const pendingTouchOrigin = useRef<{ id: number; x: number; y: number } | null>(null)
  const onInteractionResetRef = useLatestRef(options?.onInteractionReset)
  const disableFitTouchPan = Boolean(options?.disableFitTouchPan)
  const [view, setView] = useAtom(useCreateAtom<ImageView>(FIT_VIEW))
  const currentView = useRef(FIT_VIEW)

  const apply = useCallback((next: ImageView) => {
    if (!Number.isFinite(next.scale) || next.scale <= 0 || !Number.isFinite(next.x) || !Number.isFinite(next.y)) return
    currentView.current = next
    setView(next)
  }, [setView])

  const reset = useCallback(() => {
    pointers.current.clear()
    pendingTouchOrigin.current = null
    apply(FIT_VIEW)
  }, [apply])

  const compensateScale = useCallback((factor: number) => {
    if (!Number.isFinite(factor) || factor <= 0) return
    const current = currentView.current
    apply({
      scale: current.scale * factor,
      x: current.x,
      y: current.y,
    })
  }, [apply])

  const zoomTo = useCallback((scale: number, point?: Point) => {
    const bounds = frameRef.current?.getBoundingClientRect()
    if (!bounds) return
    const anchor = point ? {
      x: point.x - bounds.left - bounds.width / 2,
      y: point.y - bounds.top - bounds.height / 2,
    } : { x: 0, y: 0 }
    apply(zoomAt(currentView.current, scale, anchor))
  }, [apply])

  useEffect(() => {
    if (!enabled) {
      reset()
      return
    }
    const frame = frameRef.current
    if (!frame) return
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      if (document.activeElement !== frame) frame.focus({ preventScroll: true })
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.clientHeight : 1
      const factor = event.ctrlKey ? 0.005 : 0.002
      zoomTo(currentView.current.scale * Math.exp(-event.deltaY * unit * factor), {
        x: event.clientX, y: event.clientY,
      })
    }
    const clearTransientPointers = () => {
      pointers.current.clear()
      pendingTouchOrigin.current = null
      onInteractionResetRef.current?.()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") clearTransientPointers()
    }
    const activePointers = pointers.current
    frame.addEventListener("wheel", wheel, { passive: false })
    window.addEventListener("blur", clearTransientPointers)
    document.addEventListener("visibilitychange", onVisibilityChange)
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      pointers.current.clear()
      pendingTouchOrigin.current = null
    }) : undefined
    observer?.observe(frame)
    return () => {
      frame.removeEventListener("wheel", wheel)
      window.removeEventListener("blur", clearTransientPointers)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      observer?.disconnect()
      activePointers.clear()
      pendingTouchOrigin.current = null
    }
  }, [enabled, onInteractionResetRef, reset, zoomTo])

  const shouldDeferToGallerySwipe = (pointerType: string, pointerCount: number) => (
    disableFitTouchPan && pointerType === "touch" && pointerCount === 1 && currentView.current.scale === 1
  )

  const capturePointers = (target: HTMLDivElement) => {
    for (const pointerId of pointers.current.keys()) {
      if (!target.hasPointerCapture?.(pointerId)) {
        try { target.setPointerCapture?.(pointerId) } catch {}
      }
    }
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!enabled || event.button !== 0 || pointers.current.size >= 2) return
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (shouldDeferToGallerySwipe(event.pointerType, pointers.current.size)) {
      pendingTouchOrigin.current = null
      return
    }
    if (event.pointerType === "touch" && pointers.current.size === 1) {
      pendingTouchOrigin.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
      return
    }
    pendingTouchOrigin.current = null
    capturePointers(event.currentTarget)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return
    const pending = pendingTouchOrigin.current
    if (pending && pending.id === event.pointerId && pointers.current.size === 1) {
      if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) <= TOUCH_DRAG_DEADZONE_PX) {
        return
      }
      pendingTouchOrigin.current = null
      capturePointers(event.currentTarget)
    }
    const before = [...pointers.current.values()]
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (shouldDeferToGallerySwipe(event.pointerType, before.length)) return
    const after = [...pointers.current.values()]
    const oldMidpoint = midpoint(before)
    const newMidpoint = midpoint(after)
    if (before.length === 1) {
      apply({
        scale: currentView.current.scale,
        x: currentView.current.x + newMidpoint.x - oldMidpoint.x,
        y: currentView.current.y + newMidpoint.y - oldMidpoint.y,
      })
      return
    }
    const bounds = event.currentTarget.getBoundingClientRect()
    const anchor = {
      x: oldMidpoint.x - bounds.left - bounds.width / 2,
      y: oldMidpoint.y - bounds.top - bounds.height / 2,
    }
    const ratio = distance(after) / Math.max(1, distance(before))
    const next = zoomAt(currentView.current, currentView.current.scale * ratio, anchor)
    apply({ ...next, x: next.x + newMidpoint.x - oldMidpoint.x, y: next.y + newMidpoint.y - oldMidpoint.y })
  }

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId)
    if (pendingTouchOrigin.current?.id === event.pointerId) {
      pendingTouchOrigin.current = null
    }
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const onLostPointerCapture = (event: PointerEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    onPointerEnd(event)
  }

  const onContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    for (const pointerId of pointers.current.keys()) {
      if (event.currentTarget.hasPointerCapture?.(pointerId)) {
        try { event.currentTarget.releasePointerCapture(pointerId) } catch {}
      }
    }
    pointers.current.clear()
    pendingTouchOrigin.current = null
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!enabled || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key === "+" || event.key === "=") zoomTo(currentView.current.scale * 1.5)
    else if (event.key === "-") zoomTo(currentView.current.scale / 1.5)
    else if (event.key === "0") reset()
    else if (event.key.startsWith("Arrow")) {
      const next = currentView.current
      apply({
        ...next,
        x: next.x + (event.key === "ArrowLeft" ? 40 : event.key === "ArrowRight" ? -40 : 0),
        y: next.y + (event.key === "ArrowUp" ? 40 : event.key === "ArrowDown" ? -40 : 0),
      })
    } else return
    event.preventDefault()
  }

  return {
    frameRef,
    view,
    reset,
    compensateScale,
    zoomIn: () => zoomTo(currentView.current.scale * 1.5),
    zoomOut: () => zoomTo(currentView.current.scale / 1.5),
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: onPointerEnd,
      onPointerCancel: onPointerEnd,
      onLostPointerCapture,
      onContextMenu,
      onKeyDown,
      onDoubleClick: (event: MouseEvent<HTMLDivElement>) => {
        if (!enabled) return
        if (currentView.current.scale !== 1) reset()
        else zoomTo(2, { x: event.clientX, y: event.clientY })
      },
    },
  }
}
