"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { isSystemSwipeStart } from "@/components/ui/swipe-gesture-policy"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"

const AXIS_LOCK_PX = 10
const AXIS_RATIO = 1.2
const EDGE_GUARD_PX = 24
const TAB_SWIPE_DISTANCE_PX = 52
const TAB_SWIPE_FLICK_DISTANCE_PX = 28
const TAB_SWIPE_FLICK_VELOCITY = 0.35
const TAB_DRAG_MAX_PX = 48
const CARD_REVEAL_WIDTH_PX = 84
const CARD_REVEAL_THRESHOLD_PX = 44
const CARD_COMMIT_DISTANCE_PX = 118
const CARD_COMMIT_FLICK_DISTANCE_PX = 76
const CARD_COMMIT_FLICK_VELOCITY = 0.55
const CARD_DRAG_MAX_PX = 140
const RIGHT_EDGE_TAB_ZONE_PX = 28

interface InboxSwipeCoordContextValue {
  openCardId: string | null
  setOpenCardId: (id: string | null) => void
  hasNextTab: boolean
  claimCardGesture: () => void
}

const InboxSwipeCoordContext = createContext<InboxSwipeCoordContextValue | null>(null)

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

function rubberBand(delta: number, max: number): number {
  const sign = delta < 0 ? -1 : 1
  const abs = Math.abs(delta)
  if (abs <= max) return delta
  const extra = abs - max
  return sign * (max + extra * 0.25)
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
  const cardClaimedRef = useRef(false)
  const suppressClickRef = useRef(false)
  const [openCard, setOpenCard] = useState<{ tab: T; id: string } | null>(null)
  const openCardId = openCard?.tab === activeTab ? openCard.id : null
  const setOpenCardId = useCallback((id: string | null) => {
    setOpenCard(id === null ? null : { tab: activeTab, id })
  }, [activeTab])
  const [dragOffset, setDragOffset] = useState(0)
  const [transitionDir, setTransitionDir] = useState<"left" | "right" | null>(null)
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

  useEffect(() => {
    if (!transitionDir) return
    const timer = window.setTimeout(() => setTransitionDir(null), 220)
    return () => window.clearTimeout(timer)
  }, [transitionDir, activeTab])

  const claimCardGesture = useCallback(() => {
    cardClaimedRef.current = true
    gestureRef.current = null
    setDragOffset(0)
  }, [])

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

    cardClaimedRef.current = false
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
    if (!gesture || gesture.pointerId !== event.pointerId || cardClaimedRef.current) return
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
        if (openCardId) setOpenCardId(null)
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
  }, [hasNextTab, hasPrevTab, openCardId, setOpenCardId])

  const finishTabSwipe = useCallback((event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    gestureRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    setDragOffset(0)
    if (cancelled || gesture.axis !== "horizontal" || cardClaimedRef.current) {
      cardClaimedRef.current = false
      return
    }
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
  }, [activeIndex, hasNextTab, hasPrevTab, onSelectTab, tabs])

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }, [])

    const coordValue = useMemo<InboxSwipeCoordContextValue>(() => ({
    openCardId,
    setOpenCardId,
    hasNextTab,
    claimCardGesture,
  }), [claimCardGesture, hasNextTab, openCardId, setOpenCardId])

  return (
    <InboxSwipeCoordContext value={coordValue}>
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
    </InboxSwipeCoordContext>
  )
}

export function InboxSwipeCard({
  cardId,
  actionLabel,
  actionAriaLabel,
  actionIcon,
  actionTone = "primary",
  disabled = false,
  onAction,
  testId,
  className,
  children,
}: {
  cardId: string
  actionLabel: string
  actionAriaLabel: string
  actionIcon: ReactNode
  actionTone?: "primary" | "muted"
  disabled?: boolean
  onAction?: () => void
  testId?: string
  className?: string
  children: ReactNode
}) {
  const coord = useContext(InboxSwipeCoordContext)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const suppressClickRef = useRef(false)
  const [dragOffset, setDragOffset] = useState<number | null>(null)
  const isOpen = coord?.openCardId === cardId
  const canSwipe = Boolean(onAction) && !disabled
  const gestureRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startTime: number
    startOffset: number
    edgeZone: boolean
    axis: "pending" | "horizontal" | "vertical"
  } | null>(null)

  const effectiveOffset = dragOffset ?? (isOpen ? -CARD_REVEAL_WIDTH_PX : 0)
  const isDragging = dragOffset !== null
  const revealProgress = Math.min(1, Math.abs(effectiveOffset) / CARD_REVEAL_WIDTH_PX)
  const commitReady = Math.abs(effectiveOffset) >= CARD_COMMIT_DISTANCE_PX

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    suppressClickRef.current = false
    if (!canSwipe || !isTouchLikePointer(event)) return
    if (hasActiveSelection(event.target) || isInteractiveSwipeExclusion(event.target)) return
    const rect = wrapperRef.current?.getBoundingClientRect()
    const edgeZone = Boolean(
      rect
      && !isOpen
      && coord?.hasNextTab
      && event.clientX >= rect.right - RIGHT_EDGE_TAB_ZONE_PX,
    )
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: event.timeStamp || Date.now(),
      startOffset: isOpen ? -CARD_REVEAL_WIDTH_PX : 0,
      edgeZone,
      axis: "pending",
    }
  }, [canSwipe, coord?.hasNextTab, isOpen])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    const dx = event.clientX - gesture.startX
    const dy = event.clientY - gesture.startY
    if (gesture.axis === "pending") {
      if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return
      if (Math.abs(dx) <= Math.abs(dy) * AXIS_RATIO) {
        gesture.axis = "vertical"
        gestureRef.current = null
        return
      }
      if (!isOpen && dx > 0) {
        gestureRef.current = null
        return
      }
      if (gesture.edgeZone && dx < 0) {
        gestureRef.current = null
        return
      }
      gesture.axis = "horizontal"
      suppressClickRef.current = true
      event.currentTarget.setPointerCapture?.(event.pointerId)
      coord?.claimCardGesture()
      if (coord?.openCardId && coord.openCardId !== cardId) {
        coord.setOpenCardId(null)
      }
    }
    if (gesture.axis !== "horizontal") return
    const raw = Math.min(0, gesture.startOffset + dx)
    const clamped = Math.max(-CARD_DRAG_MAX_PX, rubberBand(raw, CARD_REVEAL_WIDTH_PX))
    setDragOffset(clamped)
  }, [cardId, coord, isOpen])

  const finishCardSwipe = useCallback((event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    gestureRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    if (cancelled || gesture.axis !== "horizontal") {
      setDragOffset(null)
      return
    }
    const dx = event.clientX - gesture.startX
    const finalOffset = Math.min(0, gesture.startOffset + dx)
    const elapsed = Math.max(1, (event.timeStamp || Date.now()) - gesture.startTime)
    const velocity = Math.abs(dx) / elapsed
    setDragOffset(null)

    if (
      dx < 0
      && (Math.abs(finalOffset) >= CARD_COMMIT_DISTANCE_PX
        || (Math.abs(finalOffset) >= CARD_COMMIT_FLICK_DISTANCE_PX && velocity >= CARD_COMMIT_FLICK_VELOCITY))
    ) {
      coord?.setOpenCardId(null)
      onAction?.()
      return
    }
    if (Math.abs(finalOffset) >= CARD_REVEAL_THRESHOLD_PX) {
      coord?.setOpenCardId(cardId)
      return
    }
    if (isOpen) coord?.setOpenCardId(null)
  }, [cardId, coord, isOpen, onAction])

  const triggerAction = useCallback(() => {
    coord?.setOpenCardId(null)
    onAction?.()
  }, [coord, onAction])

  return (
    <div
      ref={wrapperRef}
      data-slot="inbox-swipe-card"
      data-swipe-open={isOpen ? "true" : undefined}
      data-testid={testId}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finishCardSwipe(event, false)}
      onPointerCancel={(event) => finishCardSwipe(event, true)}
      className={cn("relative overflow-x-clip rounded-xl", className)}
    >
      {canSwipe && (isDragging || isOpen) && (
        <div
          aria-hidden={!isOpen}
          className={cn(
            "absolute inset-y-0 right-0 flex items-center justify-end rounded-xl pl-4 pr-2 transition-colors duration-150 motion-reduce:transition-none",
            actionTone === "primary"
              ? commitReady
                ? "bg-primary text-primary-foreground"
                : "bg-primary/90 text-primary-foreground"
              : commitReady
                ? "bg-destructive text-primary-foreground"
                : "bg-secondary text-foreground",
          )}
          style={{
            width: `${Math.max(CARD_REVEAL_WIDTH_PX, Math.abs(effectiveOffset) + 12)}px`,
            opacity: revealProgress,
          }}
        >
          <button
            type="button"
            tabIndex={isOpen ? 0 : -1}
            aria-label={actionAriaLabel}
            onClick={triggerAction}
            className="flex min-h-11 min-w-16 flex-col items-center justify-center gap-0.5 rounded-lg px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
            style={{
              transform: `scale(${0.9 + revealProgress * 0.1})`,
            }}
          >
            {actionIcon}
            <span>{actionLabel}</span>
          </button>
        </div>
      )}

      <div
        onClickCapture={(event) => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            event.preventDefault()
            event.stopPropagation()
            return
          }
          if (!isOpen) return
          event.preventDefault()
          event.stopPropagation()
          coord?.setOpenCardId(null)
        }}
        className={cn(
          "relative min-w-0",
          !isDragging && "transition-transform duration-200 ease-out motion-reduce:transition-none",
        )}
        style={effectiveOffset !== 0 ? { transform: `translate3d(${effectiveOffset}px, 0, 0)` } : undefined}
      >
        {children}
      </div>
    </div>
  )
}
