"use client"

import {
  useCallback,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { isSystemSwipeStart } from "@/components/ui/swipe-gesture-policy"
import { useTransientState } from "@/hooks/use-transient-state"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"

const AXIS_LOCK_PX = 10
const AXIS_RATIO = 1.2
const EDGE_GUARD_PX = 24
const TAB_SWIPE_DISTANCE_PX = 52
const TAB_SWIPE_FLICK_DISTANCE_PX = 28
const TAB_SWIPE_FLICK_VELOCITY = 0.35
const TAB_DRAG_MAX_PX = 48

function isTouchLikePointer(event: ReactPointerEvent<HTMLElement>): boolean {
  return event.isPrimary && (event.pointerType === "touch" || event.pointerType === "pen")
}

function hasActiveSelection(target: EventTarget | null): boolean {
  const doc = target instanceof Element ? target.ownerDocument : typeof document !== "undefined" ? document : null
  const selection = doc?.getSelection()
  return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0)
}

function isInteractiveSwipeExclusion(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']"))
}

function hasHorizontalScrollableAncestor(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let node = target instanceof HTMLElement ? target : null
  while (node && node !== boundary) {
    const style = node.ownerDocument.defaultView?.getComputedStyle(node)
    if (
      style
      && (style.overflowX === "auto" || style.overflowX === "scroll")
      && node.scrollWidth > node.clientWidth + 1
    ) {
      return true
    }
    node = node.parentElement
  }
  return false
}

export function InboxSwipeTabsHost<T extends string>({
  tabs,
  activeTab,
  onSelectTab,
  children,
  className,
}: {
  tabs: readonly T[]
  activeTab: T
  onSelectTab: (tab: T) => void
  children: ReactNode
  className?: string
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const suppressClickRef = useRef(false)
  const [dragOffset, setDragOffset] = useState(0)
  const [transitionDir, setTransitionDir] = useTransientState<"left" | "right">(220, activeTab)
  const activeIndex = Math.max(0, tabs.indexOf(activeTab))
  const hasPrevTab = activeIndex > 0
  const hasNextTab = activeIndex < tabs.length - 1

  const gestureRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startTime: number
    axis: "pending" | "horizontal" | "vertical"
  } | null>(null)

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    suppressClickRef.current = false
    if (!isTouchLikePointer(event)) return
    if (hasActiveSelection(event.target) || isInteractiveSwipeExclusion(event.target)) return
    const root = containerRef.current
    if (!root) return
    if (hasHorizontalScrollableAncestor(event.target, root)) return
    if (isSystemSwipeStart(root, event.clientX)) return
    const viewportWidth = root.ownerDocument.defaultView?.innerWidth ?? root.clientWidth
    if (viewportWidth > 0 && event.clientX < EDGE_GUARD_PX) return

    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: event.timeStamp || Date.now(),
      axis: "pending",
    }
  }, [])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    if (hasActiveSelection(event.target)) {
      gestureRef.current = null
      setDragOffset(0)
      return
    }
    const dx = event.clientX - gesture.startX
    const dy = event.clientY - gesture.startY
    if (gesture.axis === "pending") {
      if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return
      if (Math.abs(dx) > Math.abs(dy) * AXIS_RATIO) {
        gesture.axis = "horizontal"
        suppressClickRef.current = true
        event.currentTarget.setPointerCapture?.(event.pointerId)
      } else {
        gesture.axis = "vertical"
        gestureRef.current = null
        return
      }
    }
    if (gesture.axis !== "horizontal") return
    const canMove = (dx < 0 && hasNextTab) || (dx > 0 && hasPrevTab)
    const damped = canMove
      ? Math.max(-TAB_DRAG_MAX_PX, Math.min(TAB_DRAG_MAX_PX, dx * 0.35))
      : Math.max(-16, Math.min(16, dx * 0.12))
    setDragOffset(damped)
  }, [hasNextTab, hasPrevTab])

  const finishTabSwipe = useCallback((event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    gestureRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    setDragOffset(0)
    if (cancelled || gesture.axis !== "horizontal") return
    const dx = event.clientX - gesture.startX
    const elapsed = Math.max(1, (event.timeStamp || Date.now()) - gesture.startTime)
    const velocity = Math.abs(dx) / elapsed
    const committed = Math.abs(dx) >= TAB_SWIPE_DISTANCE_PX
      || (Math.abs(dx) >= TAB_SWIPE_FLICK_DISTANCE_PX && velocity >= TAB_SWIPE_FLICK_VELOCITY)
    if (!committed) return
    if (dx < 0 && hasNextTab) {
      const next = tabs[activeIndex + 1]
      if (next) {
        setTransitionDir("left")
        onSelectTab(next)
      }
    } else if (dx > 0 && hasPrevTab) {
      const prev = tabs[activeIndex - 1]
      if (prev) {
        setTransitionDir("right")
        onSelectTab(prev)
      }
    }
  }, [activeIndex, hasNextTab, hasPrevTab, onSelectTab, setTransitionDir, tabs])

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }, [])

  return (
    <div
      ref={containerRef}
      data-slot="inbox-swipe-tabs-host"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finishTabSwipe(event, false)}
      onPointerCancel={(event) => finishTabSwipe(event, true)}
      onClickCapture={onClickCapture}
      className={cn(
        "flex min-h-0 flex-1 flex-col touch-pan-y",
        transitionDir === "left" && styles.tabSwipeFromRight,
        transitionDir === "right" && styles.tabSwipeFromLeft,
        className,
      )}
      style={dragOffset !== 0 ? {
        transform: `translate3d(${dragOffset}px, 0, 0)`,
        transition: "none",
      } : undefined}
    >
      {children}
    </div>
  )
}
