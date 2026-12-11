"use client"

import { useEffect, type RefObject } from "react"

type HorizontalStripFade = "none" | "left" | "right" | "both"

const EDGE_TOLERANCE_PX = 1
const WHEEL_LINE_HEIGHT_PX = 16

function computeHorizontalStripFade(
  scrollLeft: number,
  clientWidth: number,
  scrollWidth: number,
): HorizontalStripFade {
  if (scrollWidth <= clientWidth + EDGE_TOLERANCE_PX) return "none"
  const canScrollLeft = scrollLeft > EDGE_TOLERANCE_PX
  const canScrollRight = scrollLeft + clientWidth < scrollWidth - EDGE_TOLERANCE_PX
  if (canScrollLeft && canScrollRight) return "both"
  if (canScrollLeft) return "left"
  if (canScrollRight) return "right"
  return "none"
}

function normalizeWheelDelta(delta: number, deltaMode: number, pageSize: number): number {
  if (deltaMode === 1) return delta * WHEEL_LINE_HEIGHT_PX
  if (deltaMode === 2) return delta * Math.max(pageSize, WHEEL_LINE_HEIGHT_PX)
  return delta
}

function syncFadeAttribute(element: HTMLElement) {
  const next = computeHorizontalStripFade(
    element.scrollLeft,
    element.clientWidth,
    element.scrollWidth,
  )
  if (element.getAttribute("data-scroll-fade-x") !== next) {
    element.setAttribute("data-scroll-fade-x", next)
  }
}

export function useHorizontalScrollStrip(
  ref: RefObject<HTMLElement | null>,
  {
    enabled = true,
    contentKey,
  }: {
    enabled?: boolean
    contentKey?: number
  } = {},
) {
  useEffect(() => {
    const element = ref.current
    if (!element) return
    if (!enabled) {
      element.setAttribute("data-scroll-fade-x", "none")
      return
    }

    syncFadeAttribute(element)

    const onScroll = () => syncFadeAttribute(element)
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return
      if (element.scrollWidth <= element.clientWidth + EDGE_TOLERANCE_PX) return
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      const delta = normalizeWheelDelta(event.deltaY, event.deltaMode, element.clientWidth)
      if (delta === 0) return
      event.preventDefault()
      const maxScrollLeft = Math.max(0, element.scrollWidth - element.clientWidth)
      element.scrollLeft = Math.max(0, Math.min(maxScrollLeft, element.scrollLeft + delta))
      syncFadeAttribute(element)
    }

    element.addEventListener("scroll", onScroll, { passive: true })
    element.addEventListener("wheel", onWheel, { passive: false })

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => syncFadeAttribute(element))
      observer.observe(element)
    }

    return () => {
      element.removeEventListener("scroll", onScroll)
      element.removeEventListener("wheel", onWheel)
      observer?.disconnect()
    }
  }, [contentKey, enabled, ref])
}
