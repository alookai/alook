"use client"

import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { isSystemSwipeStart } from "@/components/ui/swipe-gesture-policy"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"

const AXIS_LOCK_PX = 10
const AXIS_RATIO = 1.2
const EDGE_GUARD_PX = 24
const SWIPE_COMMIT_MAX_PX = 84
const SWIPE_COMMIT_RATIO = 0.22
const SWIPE_FLICK_DISTANCE_PX = 24
const SWIPE_FLICK_VELOCITY = 0.3
const SETTLE_DURATION_MS = 270
const FALLBACK_DECK_WIDTH_PX = 360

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
  return Boolean(target.closest("input, textarea, select, [contenteditable='true'], [data-swipe-ignore]"))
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

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

function rubberBandOffset(dx: number): number {
  return Math.sign(dx) * 28 * (1 - Math.exp(-Math.abs(dx) / 140))
}

type DeckSlotOffset = -1 | 0 | 1 | 2

export type InboxUnreadCardDeckHandle = {
  goNext: () => void
  goPrev: () => void
}

type InboxUnreadCardDeckProps<T> = {
  items: readonly T[]
  getKey: (item: T) => string
  activeIndex: number
  onActiveIndexChange: (nextIndex: number) => void
  renderCard: (
    item: T,
    meta: {
      index: number
      slot: DeckSlotOffset
      isActive: boolean
      isPreviewOnly: boolean
    },
  ) => ReactNode
  promotedKey?: string | null
  className?: string
}

function InboxUnreadCardDeckInner<T>(
  {
    items,
    getKey,
    activeIndex,
    onActiveIndexChange,
    renderCard,
    promotedKey,
    className,
  }: InboxUnreadCardDeckProps<T>,
  ref: React.ForwardedRef<InboxUnreadCardDeckHandle>,
) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const suppressClickRef = useRef(false)
  const settleTimerRef = useRef<number | null>(null)
  const settlingRef = useRef(false)
  const rafRef = useRef<number | null>(null)

  const gestureRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startTime: number
    axis: "pending" | "horizontal" | "vertical"
  } | null>(null)

  const clampedIndex = items.length > 0 ? Math.max(0, Math.min(activeIndex, items.length - 1)) : 0
  const hasPrev = clampedIndex > 0
  const hasNext = clampedIndex < items.length - 1

  const applyVars = useCallback((vars: {
    frontX: number
    prevX: number
    nextP: number
    prevP: number
  }) => {
    const el = viewportRef.current
    if (!el) return
    el.style.setProperty("--deck-front-x", `${vars.frontX}px`)
    el.style.setProperty("--deck-prev-x", `${vars.prevX}px`)
    el.style.setProperty("--deck-next-p", `${vars.nextP}`)
    el.style.setProperty("--deck-prev-p", `${vars.prevP}`)
  }, [])

  const resetDeckImmediate = useCallback(() => {
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    settlingRef.current = false
    const el = viewportRef.current
    if (el) {
      el.setAttribute("data-deck-phase", "idle")
    }
    applyVars({ frontX: 0, prevX: 0, nextP: 0, prevP: 0 })
  }, [applyVars])

  const bindViewport = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node
    return () => {
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current)
        settleTimerRef.current = null
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      settlingRef.current = false
    }
  }, [])

  const animateToStep = useCallback((direction: "next" | "prev" | "cancel", fromGesture = false) => {
    const el = viewportRef.current
    const measuredWidth = el?.clientWidth ?? 0
    const nextIndex = direction === "next"
      ? clampedIndex + 1
      : direction === "prev"
        ? clampedIndex - 1
        : clampedIndex

    if (direction === "next" && !hasNext) return
    if (direction === "prev" && !hasPrev) return

    if (direction === "cancel") {
      if (!el || measuredWidth === 0 || prefersReducedMotion()) {
        resetDeckImmediate()
        return
      }
      settlingRef.current = true
      el.setAttribute("data-deck-phase", "settling")
      applyVars({ frontX: 0, prevX: 0, nextP: 0, prevP: 0 })
      settleTimerRef.current = window.setTimeout(() => {
        resetDeckImmediate()
      }, SETTLE_DURATION_MS)
      return
    }

    if (!el || measuredWidth === 0 || prefersReducedMotion()) {
      resetDeckImmediate()
      onActiveIndexChange(nextIndex)
      return
    }

    settlingRef.current = true
    el.setAttribute("data-deck-phase", "settling")

    const commitMotion = () => {
      if (direction === "next") {
        applyVars({
          frontX: -(measuredWidth + 24),
          prevX: 0,
          nextP: 1,
          prevP: 0,
        })
      } else {
        applyVars({
          frontX: 0,
          prevX: measuredWidth + 20,
          nextP: 0,
          prevP: 1,
        })
      }
      settleTimerRef.current = window.setTimeout(() => {
        resetDeckImmediate()
        onActiveIndexChange(nextIndex)
      }, SETTLE_DURATION_MS)
    }

    if (!fromGesture) {
      // Force initial resting transform before applying target vars so CSS transition runs smoothly.
      applyVars({ frontX: 0, prevX: 0, nextP: 0, prevP: 0 })
      void el.offsetWidth
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        commitMotion()
      })
    } else {
      commitMotion()
    }
  }, [applyVars, clampedIndex, hasNext, hasPrev, onActiveIndexChange, resetDeckImmediate])

  useImperativeHandle(ref, () => ({
    goNext: () => {
      if (settlingRef.current || !hasNext) return
      animateToStep("next")
    },
    goPrev: () => {
      if (settlingRef.current || !hasPrev) return
      animateToStep("prev")
    },
  }), [animateToStep, hasNext, hasPrev])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    suppressClickRef.current = false
    if (settlingRef.current) return
    if (!isTouchLikePointer(event)) return
    if (items.length <= 1) return
    if (hasActiveSelection(event.target) || isInteractiveSwipeExclusion(event.target)) return
    const root = viewportRef.current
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
  }, [items.length])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    if (hasActiveSelection(event.target)) {
      gestureRef.current = null
      resetDeckImmediate()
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
        viewportRef.current?.setAttribute("data-deck-phase", "dragging")
      } else {
        gesture.axis = "vertical"
        gestureRef.current = null
        return
      }
    }

    if (gesture.axis !== "horizontal") return
    const width = viewportRef.current?.clientWidth || FALLBACK_DECK_WIDTH_PX
    if (dx < 0) {
      if (hasNext) {
        const progress = Math.max(0, Math.min(1, -dx / width))
        applyVars({ frontX: dx, prevX: 0, nextP: progress, prevP: 0 })
      } else {
        applyVars({ frontX: rubberBandOffset(dx), prevX: 0, nextP: 0, prevP: 0 })
      }
    } else if (dx > 0) {
      if (hasPrev) {
        const progress = Math.max(0, Math.min(1, dx / width))
        applyVars({ frontX: 0, prevX: dx, nextP: 0, prevP: progress })
      } else {
        applyVars({ frontX: rubberBandOffset(dx), prevX: 0, nextP: 0, prevP: 0 })
      }
    } else {
      applyVars({ frontX: 0, prevX: 0, nextP: 0, prevP: 0 })
    }
  }, [applyVars, hasNext, hasPrev, resetDeckImmediate])

  const finishGesture = useCallback((event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    gestureRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    if (gesture.axis !== "horizontal") return
    if (cancelled) {
      animateToStep("cancel")
      return
    }
    const dx = event.clientX - gesture.startX
    const elapsed = Math.max(1, (event.timeStamp || Date.now()) - gesture.startTime)
    const velocity = Math.abs(dx) / elapsed
    const width = viewportRef.current?.clientWidth || FALLBACK_DECK_WIDTH_PX
    const distanceThreshold = Math.min(width * SWIPE_COMMIT_RATIO, SWIPE_COMMIT_MAX_PX)
    const committed = Math.abs(dx) >= distanceThreshold
      || (Math.abs(dx) >= SWIPE_FLICK_DISTANCE_PX && velocity >= SWIPE_FLICK_VELOCITY)

    if (committed && dx < 0 && hasNext) {
      animateToStep("next", true)
    } else if (committed && dx > 0 && hasPrev) {
      animateToStep("prev", true)
    } else {
      animateToStep("cancel", true)
    }
  }, [animateToStep, hasNext, hasPrev])

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }, [])

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (items.length <= 1 || settlingRef.current) return
    if (isInteractiveSwipeExclusion(event.target)) return
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (event.key === "ArrowRight" && hasNext) {
      event.preventDefault()
      animateToStep("next")
    } else if (event.key === "ArrowLeft" && hasPrev) {
      event.preventDefault()
      animateToStep("prev")
    }
  }, [animateToStep, hasNext, hasPrev, items.length])

  const slots: Array<{ index: number; slot: DeckSlotOffset }> = []
  if (clampedIndex > 0) slots.push({ index: clampedIndex - 1, slot: -1 })
  if (clampedIndex < items.length) slots.push({ index: clampedIndex, slot: 0 })
  if (clampedIndex + 1 < items.length) slots.push({ index: clampedIndex + 1, slot: 1 })
  if (clampedIndex + 2 < items.length) slots.push({ index: clampedIndex + 2, slot: 2 })

  const hasStackDepth = items.length > 1

  return (
    <div
      data-testid={tid.inboxUnreadDeck}
      data-slot="inbox-unread-deck"
      className={cn(
        "relative flex min-h-0 flex-1 flex-col overflow-x-clip px-3",
        hasStackDepth ? "pb-5" : "pb-3",
        className,
      )}
      onKeyDown={onKeyDown}
    >
      <div
        ref={bindViewport}
        data-deck-phase="idle"
        className={cn(styles.deckViewport, "min-h-0 flex-1")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => finishGesture(event, false)}
        onPointerCancel={(event) => finishGesture(event, true)}
        onClickCapture={onClickCapture}
      >
        {slots.map(({ index, slot }) => {
          const item = items[index]
          if (!item) return null
          const key = getKey(item)
          const isActive = slot === 0
          const isPromoted = isActive && promotedKey === key
          return (
            <div
              key={key}
              data-deck-slot={slot}
              data-deck-active={isActive ? "true" : "false"}
              aria-hidden={!isActive || undefined}
              className={cn(
                styles.deckSlot,
                !isActive && "pointer-events-none select-none",
                isPromoted && styles.deckCardPromote,
              )}
            >
              {renderCard(item, {
                index,
                slot,
                isActive,
                isPreviewOnly: slot === 2,
              })}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export const InboxUnreadCardDeck = forwardRef(InboxUnreadCardDeckInner) as <T>(
  props: InboxUnreadCardDeckProps<T> & { ref?: React.ForwardedRef<InboxUnreadCardDeckHandle> },
) => ReactNode
