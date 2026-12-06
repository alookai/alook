"use client"

import { useCallback, useLayoutEffect, useRef } from "react"
import type React from "react"

export function shouldTranslateVerticalWheel({
  enabled,
  deltaX,
  deltaY,
  ctrlKey,
  shiftKey,
  scrollLeft,
  scrollWidth,
  clientWidth,
}: {
  enabled: boolean
  deltaX: number
  deltaY: number
  ctrlKey: boolean
  shiftKey: boolean
  scrollLeft: number
  scrollWidth: number
  clientWidth: number
}): boolean {
  if (!enabled || ctrlKey || shiftKey || deltaX !== 0 || deltaY === 0) return false
  const maxScrollLeft = Math.max(0, scrollWidth - clientWidth)
  return maxScrollLeft > 1 && (deltaY < 0 ? scrollLeft > 1 : scrollLeft < maxScrollLeft - 1)
}

export function useHorizontalOverflowRail<
  TScroller extends HTMLElement,
  TSelected extends HTMLElement,
>({
  contentKey,
  selectedKey,
  scrollStep = 48,
  preserveChildKeyboard = false,
  mapVerticalWheelToHorizontal = false,
  dragToScroll = false,
}: {
  contentKey: string
  selectedKey: string | null
  scrollStep?: number
  preserveChildKeyboard?: boolean
  mapVerticalWheelToHorizontal?: boolean
  dragToScroll?: boolean
}) {
  const scrollerRef = useRef<TScroller>(null)
  const selectedRef = useRef<TSelected>(null)
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const selected = selectedRef.current
    if (!scroller || !selected) return
    const reveal = () => {
      const scrollerRect = scroller.getBoundingClientRect()
      const selectedRect = selected.getBoundingClientRect()
      const style = getComputedStyle(scroller)
      const left = scrollerRect.left + (Number.parseFloat(style.scrollPaddingLeft) || 0)
      const right = scrollerRect.right - (Number.parseFloat(style.scrollPaddingRight) || 0)
      if (selectedRect.left < left) {
        scroller.scrollLeft -= left - selectedRect.left
      } else if (selectedRect.right > right) {
        scroller.scrollLeft += selectedRect.right - right
      }
    }
    reveal()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(reveal)
    observer.observe(scroller)
    observer.observe(selected)
    return () => observer.disconnect()
  }, [contentKey, selectedKey])

  const onKeyDown = useCallback((event: React.KeyboardEvent<TScroller>) => {
    const childOwnsKeyboard = preserveChildKeyboard && event.target !== event.currentTarget
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (!childOwnsKeyboard) event.preventDefault()
      event.currentTarget.scrollLeft += event.key === "ArrowLeft" ? -scrollStep : scrollStep
    } else if (event.key === "Home" || event.key === "End") {
      if (!childOwnsKeyboard) event.preventDefault()
      event.currentTarget.scrollLeft = event.key === "Home"
        ? 0
        : event.currentTarget.scrollWidth - event.currentTarget.clientWidth
    }
  }, [preserveChildKeyboard, scrollStep])

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || !mapVerticalWheelToHorizontal) return
    const onWheel = (event: WheelEvent) => {
      if (!shouldTranslateVerticalWheel({
        enabled: true,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        scrollLeft: scroller.scrollLeft,
        scrollWidth: scroller.scrollWidth,
        clientWidth: scroller.clientWidth,
      })) return
      event.preventDefault()
      scroller.scrollLeft += event.deltaY
    }
    scroller.addEventListener("wheel", onWheel, { passive: false })
    return () => scroller.removeEventListener("wheel", onWheel)
  }, [mapVerticalWheelToHorizontal])

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || !dragToScroll) return
    let drag: { pointerId: number; startX: number; startScroll: number; moved: boolean } | null = null
    let blurGuardAttached = false
    const onWindowBlur = () => endDrag(false)
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") endDrag(false)
    }
    const attachBlurGuard = () => {
      if (blurGuardAttached) return
      blurGuardAttached = true
      window.addEventListener("blur", onWindowBlur)
      document.addEventListener("visibilitychange", onVisibilityChange)
    }
    const detachBlurGuard = () => {
      if (!blurGuardAttached) return
      blurGuardAttached = false
      window.removeEventListener("blur", onWindowBlur)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
    const endDrag = (suppressClick: boolean) => {
      detachBlurGuard()
      if (!drag) return
      const active = drag
      drag = null
      if (scroller.hasPointerCapture?.(active.pointerId)) {
        try { scroller.releasePointerCapture(active.pointerId) } catch {}
      }
      if (active.moved) {
        delete scroller.dataset.dragging
        if (suppressClick) {
          const suppress = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation() }
          scroller.addEventListener("click", suppress, { capture: true, once: true })
          setTimeout(() => scroller.removeEventListener("click", suppress, { capture: true }), 0)
        }
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return
      drag = { pointerId: event.pointerId, startX: event.clientX, startScroll: scroller.scrollLeft, moved: false }
      attachBlurGuard()
    }
    const onPointerMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return
      const distance = event.clientX - drag.startX
      if (!drag.moved && Math.abs(distance) < 4) return
      if (!drag.moved) {
        drag.moved = true
        scroller.setPointerCapture?.(event.pointerId)
        scroller.dataset.dragging = "true"
      }
      scroller.scrollLeft = drag.startScroll - distance
    }
    const onPointerEnd = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return
      endDrag(event.type === "pointerup")
    }
    scroller.addEventListener("pointerdown", onPointerDown)
    scroller.addEventListener("pointermove", onPointerMove)
    scroller.addEventListener("pointerup", onPointerEnd)
    scroller.addEventListener("pointercancel", onPointerEnd)
    scroller.addEventListener("lostpointercapture", onPointerEnd)
    return () => {
      endDrag(false)
      scroller.removeEventListener("pointerdown", onPointerDown)
      scroller.removeEventListener("pointermove", onPointerMove)
      scroller.removeEventListener("pointerup", onPointerEnd)
      scroller.removeEventListener("pointercancel", onPointerEnd)
      scroller.removeEventListener("lostpointercapture", onPointerEnd)
    }
  }, [dragToScroll])

  return { onKeyDown, scrollerRef, selectedRef }
}
