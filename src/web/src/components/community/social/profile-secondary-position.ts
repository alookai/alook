"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useLayoutEffect, useRef } from "react"
import { useSafeAreaBoundary } from "@/hooks/use-safe-area-boundary"

export type AuditPreviewPlacement = "right" | "left" | "top" | "bottom"

type RectLike = Pick<DOMRect, "top" | "right" | "bottom" | "left" | "width" | "height">

export function resolveAuditPreviewPlacement({
  card,
  preview,
  viewportWidth,
  viewportHeight,
  viewportLeft = 0,
  viewportTop = 0,
  gap = 8,
}: {
  card: RectLike
  preview: Pick<RectLike, "width" | "height">
  viewportWidth: number
  viewportHeight: number
  viewportLeft?: number
  viewportTop?: number
  gap?: number
}): AuditPreviewPlacement {
  const room = {
    right: viewportLeft + viewportWidth - card.right,
    left: card.left - viewportLeft,
    top: card.top - viewportTop,
    bottom: viewportTop + viewportHeight - card.bottom,
  }
  const sideCrossAxisFits = preview.height <= viewportHeight - gap * 2
  const verticalCrossAxisFits = preview.width <= viewportWidth - gap * 2

  if (sideCrossAxisFits && room.right >= preview.width + gap) return "right"
  if (sideCrossAxisFits && room.left >= preview.width + gap) return "left"
  if (verticalCrossAxisFits && room.top >= preview.height + gap) return "top"
  if (verticalCrossAxisFits && room.bottom >= preview.height + gap) return "bottom"

  return (Object.entries(room) as Array<[AuditPreviewPlacement, number]>)
    .sort((a, b) => b[1] - a[1])[0]?.[0] ?? "right"
}

type AuditPreviewPosition = {
  placement: AuditPreviewPlacement
  left: number | string
  top: number
  height?: number
}

type MeasuredAuditPreviewPosition = AuditPreviewPosition & {
  measurementKey: string
}

function clamp(value: number, min: number, max: number): number {
  if (min > max) return value
  return Math.min(Math.max(value, min), max)
}

export function useProfileSecondaryPosition(
  enabled: boolean,
  previewId: string | undefined,
  x: number,
  y: number,
) {
  const boundary = useSafeAreaBoundary(Boolean(enabled && previewId))
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const previewRef = useRef<HTMLDivElement | null>(null)
  const [measuredPosition, setMeasuredPosition] = useAtom(useCreateAtom<MeasuredAuditPreviewPosition | null>(null))
  const measurementKey = enabled && previewId ? `${previewId}:${x}:${y}` : null

  useLayoutEffect(() => {
    if (!measurementKey) {
      setMeasuredPosition(null)
      return
    }
    const activeMeasurementKey = measurementKey

    let active = true
    let frame = 0
    const observedMotionElements = new Set<HTMLElement>()
    const observedResizeElements = new Set<HTMLElement>()
    const observedAnimations = new WeakSet<Animation>()
    const animationCleanups: Array<() => void> = []
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update)

    const attachResizeObserver = (element: HTMLElement | null) => {
      if (!element || !observer || observedResizeElements.has(element)) return
      observedResizeElements.add(element)
      observer.observe(element)
    }

    const attachMotionListeners = (element: HTMLElement | null) => {
      if (!element || observedMotionElements.has(element)) return
      observedMotionElements.add(element)
      element.addEventListener("animationend", update)
      element.addEventListener("animationcancel", update)
      element.addEventListener("transitionend", update)
      element.addEventListener("transitioncancel", update)
    }

    const observeAnimations = (element: HTMLElement | null) => {
      if (!element || typeof element.getAnimations !== "function") return
      for (const animation of element.getAnimations()) {
        if (observedAnimations.has(animation)) continue
        observedAnimations.add(animation)
        let settled = false
        const onDone = () => {
          if (!active || settled) return
          settled = true
          update()
        }
        if (typeof animation.addEventListener === "function") {
          animation.addEventListener("finish", onDone, { once: true })
          animation.addEventListener("cancel", onDone, { once: true })
          animationCleanups.push(() => {
            animation.removeEventListener?.("finish", onDone)
            animation.removeEventListener?.("cancel", onDone)
          })
        }
        if (typeof animation.finished?.then === "function") {
          void animation.finished.then(onDone, onDone)
        }
      }
    }

    function update() {
      if (!active) return
      const cardElement = cardRef.current
      const previewElement = previewRef.current
      const popoverElement = popoverRef.current
      attachMotionListeners(popoverElement)
      attachMotionListeners(cardElement)
      attachResizeObserver(cardElement)
      attachResizeObserver(previewElement)
      observeAnimations(cardElement)
      observeAnimations(popoverElement)
      if (!cardElement || !previewElement) return

      const popoverRect = popoverElement?.getBoundingClientRect()
      const hasPopoverLayout = Boolean(
        popoverElement && popoverRect && (
          popoverRect.width > 0
          || popoverRect.height > 0
          || popoverRect.left !== 0
          || popoverRect.top !== 0
          || popoverElement.offsetWidth > 0
          || popoverElement.offsetHeight > 0
        ),
      )
      const fallbackCardRect = hasPopoverLayout ? null : cardElement.getBoundingClientRect()
      const cardOffsetLeft = hasPopoverLayout ? cardElement.offsetLeft : 0
      const cardOffsetTop = hasPopoverLayout ? cardElement.offsetTop : 0
      const cardLeft = hasPopoverLayout && popoverRect
        ? popoverRect.left + cardOffsetLeft
        : fallbackCardRect!.left
      const cardTop = hasPopoverLayout && popoverRect
        ? popoverRect.top + cardOffsetTop
        : fallbackCardRect!.top
      const card = {
        top: cardTop,
        right: cardLeft + cardElement.offsetWidth,
        bottom: cardTop + cardElement.offsetHeight,
        left: cardLeft,
        width: cardElement.offsetWidth,
        height: cardElement.offsetHeight,
      }
      const preview = {
        width: previewElement.offsetWidth,
        height: previewElement.offsetHeight,
      }
      const gap = 8
      const margin = 8
      const viewportLeft = boundary?.left ?? 0
      const viewportTop = boundary?.top ?? 0
      const viewportWidth = boundary?.width ?? window.innerWidth
      const viewportHeight = boundary?.height ?? window.innerHeight
      const placement = resolveAuditPreviewPlacement({
        card,
        preview,
        viewportLeft, viewportTop, viewportWidth, viewportHeight,
        gap,
      })

      const targetHeight = card.height
      const verticalOffset = clamp(
        0,
        viewportTop + margin - card.top,
        viewportTop + viewportHeight - margin - targetHeight - card.top,
      )
      const horizontalOffset = clamp(
        card.width - preview.width,
        viewportLeft + margin - card.left,
        viewportLeft + viewportWidth - margin - preview.width - card.left,
      )
      const next: MeasuredAuditPreviewPosition = placement === "right"
        ? { measurementKey: activeMeasurementKey, placement, left: cardOffsetLeft + card.width + gap, top: cardOffsetTop + verticalOffset, height: card.height }
        : placement === "left"
          ? { measurementKey: activeMeasurementKey, placement, left: cardOffsetLeft - preview.width - gap, top: cardOffsetTop + verticalOffset, height: card.height }
          : placement === "top"
            ? { measurementKey: activeMeasurementKey, placement, left: cardOffsetLeft + horizontalOffset, top: cardOffsetTop - preview.height - gap, height: card.height }
            : { measurementKey: activeMeasurementKey, placement, left: cardOffsetLeft + horizontalOffset, top: cardOffsetTop + card.height + gap, height: card.height }

      setMeasuredPosition((current) => current?.measurementKey === next.measurementKey
        && current.placement === next.placement
        && current.left === next.left
        && current.top === next.top
        && current.height === next.height
        ? current
        : next)
    }

    update()
    frame = requestAnimationFrame(update)
    window.addEventListener("resize", update)
    window.addEventListener("scroll", update, true)
    return () => {
      active = false
      cancelAnimationFrame(frame)
      window.removeEventListener("resize", update)
      window.removeEventListener("scroll", update, true)
      for (const element of observedMotionElements) {
        element.removeEventListener("animationend", update)
        element.removeEventListener("animationcancel", update)
        element.removeEventListener("transitionend", update)
        element.removeEventListener("transitioncancel", update)
      }
      observedMotionElements.clear()
      observedResizeElements.clear()
      for (const cleanup of animationCleanups) cleanup()
      animationCleanups.length = 0
      observer?.disconnect()
    }
  }, [boundary, measurementKey, setMeasuredPosition])

  const ready = measurementKey !== null
    && measuredPosition?.measurementKey === measurementKey
  return {
    popoverRef,
    cardRef,
    previewRef,
    position: ready ? measuredPosition : null,
    ready,
  }
}
