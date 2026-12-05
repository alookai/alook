"use client"

import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { flushSync } from "react-dom"
import { isSystemSwipeStart } from "@/components/ui/swipe-gesture-policy"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"

const AXIS_LOCK_PX = 8
const AXIS_RATIO = 1.25
const EDGE_GUARD_PX = 24
const SWIPE_COMMIT_MAX_PX = 84
const SWIPE_COMMIT_RATIO = 0.22
const SWIPE_FLICK_DISTANCE_PX = 24
const SWIPE_FLICK_VELOCITY = 0.3
const SETTLE_DURATION_MS = 290
const FALLBACK_DECK_WIDTH_PX = 340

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
  return Math.sign(dx) * 26 * (1 - Math.exp(-Math.abs(dx) / 140))
}

type DeckSlotOffset = -2 | -1 | 0 | 1 | 2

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

const MAX_VISIBLE_DOTS = 7

function computeDotWindow(total: number, active: number): { start: number; end: number } {
  if (total <= MAX_VISIBLE_DOTS) return { start: 0, end: total }
  const half = Math.floor(MAX_VISIBLE_DOTS / 2)
  const start = Math.max(0, Math.min(active - half, total - MAX_VISIBLE_DOTS))
  return { start, end: start + MAX_VISIBLE_DOTS }
}

export function InboxUnreadCardDeck<T>({
  items,
  getKey,
  activeIndex,
  onActiveIndexChange,
  renderCard,
  promotedKey,
  className,
}: InboxUnreadCardDeckProps<T>) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const dotsPillRef = useRef<HTMLDivElement>(null)
  const suppressClickRef = useRef(false)
  const scrubSuppressClickRef = useRef(false)
  const settleTimerRef = useRef<number | null>(null)
  const settleCleanupRef = useRef<(() => void) | null>(null)
  const settlingRef = useRef(false)
  const rafRef = useRef<number | null>(null)

  const scrubRef = useRef<{
    pointerId: number
    startX: number
    active: boolean
    lastIndex: number
  } | null>(null)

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
    nextP: number
    prevP: number
  }) => {
    const el = viewportRef.current
    if (!el) return
    el.style.setProperty("--deck-front-x", `${vars.frontX}px`)
    el.style.setProperty("--deck-next-p", `${vars.nextP}`)
    el.style.setProperty("--deck-prev-p", `${vars.prevP}`)
  }, [])

  const resetDeckImmediate = useCallback(() => {
    if (settleCleanupRef.current) {
      settleCleanupRef.current()
      settleCleanupRef.current = null
    }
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
      el.removeAttribute("data-deck-commit")
      el.removeAttribute("data-deck-dir")
    }
    applyVars({ frontX: 0, nextP: 0, prevP: 0 })
  }, [applyVars])

  const bindViewport = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node
    if (!node) return

    let touchLock: { startX: number; startY: number; axis: "pending" | "horizontal" | "vertical" } | null = null

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        touchLock = null
        return
      }
      if (hasActiveSelection(event.target) || isInteractiveSwipeExclusion(event.target)) {
        touchLock = null
        return
      }
      if (hasHorizontalScrollableAncestor(event.target, node)) {
        touchLock = null
        return
      }
      const touch = event.touches[0]!
      if (isSystemSwipeStart(node, touch.clientX)) {
        touchLock = null
        return
      }
      const viewportWidth = node.ownerDocument.defaultView?.innerWidth ?? node.clientWidth
      if (viewportWidth > 0 && touch.clientX < EDGE_GUARD_PX) {
        touchLock = null
        return
      }
      touchLock = { startX: touch.clientX, startY: touch.clientY, axis: "pending" }
    }

    const onTouchMove = (event: TouchEvent) => {
      if (!touchLock || event.touches.length !== 1) return
      const touch = event.touches[0]!
      const dx = touch.clientX - touchLock.startX
      const dy = touch.clientY - touchLock.startY
      if (touchLock.axis === "pending") {
        if (Math.hypot(dx, dy) < AXIS_LOCK_PX) {
          // If the gesture is already predominantly horizontal before lock distance, prevent vertical jitter early.
          if (Math.abs(dx) > 3 && Math.abs(dx) > Math.abs(dy) * AXIS_RATIO && event.cancelable) {
            event.preventDefault()
          }
          return
        }
        if (Math.abs(dx) > Math.abs(dy) * AXIS_RATIO) {
          touchLock.axis = "horizontal"
        } else {
          touchLock.axis = "vertical"
          return
        }
      }
      if (touchLock.axis === "horizontal" && event.cancelable) {
        event.preventDefault()
      }
    }

    const clearTouchLock = () => {
      touchLock = null
    }

    node.addEventListener("touchstart", onTouchStart, { passive: true })
    node.addEventListener("touchmove", onTouchMove, { passive: false })
    node.addEventListener("touchend", clearTouchLock, { passive: true })
    node.addEventListener("touchcancel", clearTouchLock, { passive: true })

    return () => {
      node.removeEventListener("touchstart", onTouchStart)
      node.removeEventListener("touchmove", onTouchMove)
      node.removeEventListener("touchend", clearTouchLock)
      node.removeEventListener("touchcancel", clearTouchLock)
      if (settleCleanupRef.current) {
        settleCleanupRef.current()
        settleCleanupRef.current = null
      }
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
      el.removeAttribute("data-deck-commit")
      applyVars({ frontX: 0, nextP: 0, prevP: 0 })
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
      el.setAttribute("data-deck-dir", direction)
      el.setAttribute("data-deck-commit", direction)
      if (direction === "next") {
        applyVars({ frontX: -22, nextP: 1, prevP: 0 })
      } else {
        applyVars({ frontX: 22, nextP: 0, prevP: 1 })
      }

      const incomingSlot = el.querySelector<HTMLElement>(
        `[data-deck-slot="${direction === "next" ? "1" : "-1"}"]`,
      )
      let completed = false
      const completeCommit = () => {
        if (completed) return
        completed = true
        if (settleCleanupRef.current) {
          settleCleanupRef.current()
          settleCleanupRef.current = null
        }
        if (settleTimerRef.current !== null) {
          window.clearTimeout(settleTimerRef.current)
          settleTimerRef.current = null
        }
        // Commit the new active index synchronously and clear CSS vars in the
        // exact same paint frame so the card stack never flashes back 1 frame.
        flushSync(() => {
          onActiveIndexChange(nextIndex)
        })
        resetDeckImmediate()
      }

      if (incomingSlot) {
        const onTransitionEnd = (event: TransitionEvent) => {
          if (event.target !== incomingSlot || event.propertyName !== "transform") return
          completeCommit()
        }
        incomingSlot.addEventListener("transitionend", onTransitionEnd)
        settleCleanupRef.current = () => {
          incomingSlot.removeEventListener("transitionend", onTransitionEnd)
        }
      }

      settleTimerRef.current = window.setTimeout(completeCommit, SETTLE_DURATION_MS + 60)
    }

    if (!fromGesture) {
      applyVars({ frontX: 0, nextP: 0, prevP: 0 })
      void el.offsetWidth
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        commitMotion()
      })
    } else {
      commitMotion()
    }
  }, [applyVars, clampedIndex, hasNext, hasPrev, onActiveIndexChange, resetDeckImmediate])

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
    const el = viewportRef.current
    const width = el?.clientWidth || FALLBACK_DECK_WIDTH_PX
    if (dx < 0) {
      el?.setAttribute("data-deck-dir", "next")
      if (hasNext) {
        const progress = Math.max(0, Math.min(1, -dx / width))
        applyVars({ frontX: dx, nextP: progress, prevP: 0 })
      } else {
        applyVars({ frontX: rubberBandOffset(dx), nextP: 0, prevP: 0 })
      }
    } else if (dx > 0) {
      el?.setAttribute("data-deck-dir", "prev")
      if (hasPrev) {
        const progress = Math.max(0, Math.min(1, dx / width))
        applyVars({ frontX: dx, nextP: 0, prevP: progress })
      } else {
        applyVars({ frontX: rubberBandOffset(dx), nextP: 0, prevP: 0 })
      }
    } else {
      el?.removeAttribute("data-deck-dir")
      applyVars({ frontX: 0, nextP: 0, prevP: 0 })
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
      animateToStep("cancel", true)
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

  const onScrubPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    scrubSuppressClickRef.current = false
    if (!event.isPrimary || items.length <= 1) return
    if (event.pointerType === "mouse" && event.button !== 0) return
    scrubRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      active: false,
      lastIndex: clampedIndex,
    }
  }, [clampedIndex, items.length])

  const onScrubPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const scrub = scrubRef.current
    if (!scrub || scrub.pointerId !== event.pointerId) return
    if (!scrub.active) {
      if (Math.abs(event.clientX - scrub.startX) < 4) return
      scrub.active = true
      scrubSuppressClickRef.current = true
      event.currentTarget.setPointerCapture?.(event.pointerId)
      dotsPillRef.current?.setAttribute("data-scrubbing", "true")
    }
    const pill = dotsPillRef.current
    if (!pill) return
    const rect = pill.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
    const nextIndex = Math.round(ratio * (items.length - 1))
    if (nextIndex !== scrub.lastIndex) {
      scrub.lastIndex = nextIndex
      resetDeckImmediate()
      onActiveIndexChange(nextIndex)
    }
  }, [items.length, onActiveIndexChange, resetDeckImmediate])

  const finishScrub = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const scrub = scrubRef.current
    if (!scrub || scrub.pointerId !== event.pointerId) return
    scrubRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    dotsPillRef.current?.removeAttribute("data-scrubbing")
  }, [])

  const onScrubClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!scrubSuppressClickRef.current) return
    scrubSuppressClickRef.current = false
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

  const [mountedKeys, setMountedKeys] = useState<string[]>([])
  const slots: Array<{ index: number; slot: DeckSlotOffset }> = []
  if (clampedIndex > 1) slots.push({ index: clampedIndex - 2, slot: -2 })
  if (clampedIndex > 0) slots.push({ index: clampedIndex - 1, slot: -1 })
  if (clampedIndex < items.length) slots.push({ index: clampedIndex, slot: 0 })
  if (clampedIndex + 1 < items.length) slots.push({ index: clampedIndex + 1, slot: 1 })
  if (clampedIndex + 2 < items.length) slots.push({ index: clampedIndex + 2, slot: 2 })

  const visibleByKey = new Map<string, { index: number; slot: DeckSlotOffset; item: T }>()
  const visibleOrder: string[] = []
  for (const { index, slot } of slots) {
    const item = items[index]
    if (!item) continue
    const key = getKey(item)
    if (visibleByKey.has(key)) continue
    visibleByKey.set(key, { index, slot, item })
    visibleOrder.push(key)
  }

  const nextMountedKeys: string[] = []
  for (const key of mountedKeys) {
    if (visibleByKey.has(key)) nextMountedKeys.push(key)
  }
  for (const key of visibleOrder) {
    if (!nextMountedKeys.includes(key)) nextMountedKeys.push(key)
  }
  if (
    nextMountedKeys.length !== mountedKeys.length
    || nextMountedKeys.some((key, index) => mountedKeys[index] !== key)
  ) {
    setMountedKeys(nextMountedKeys)
  }

  const isFanned = items.length > 1
  const dotWindow = computeDotWindow(items.length, clampedIndex)

  return (
    <div
      data-testid={tid.inboxUnreadDeck}
      data-slot="inbox-unread-deck"
      data-base-ui-swipe-ignore=""
      className={cn("relative flex min-h-0 flex-1 flex-col overflow-x-clip", className)}
      onKeyDown={onKeyDown}
    >
      <div
        className={cn(
          "relative flex min-h-0 flex-1 flex-col",
          styles.deckContainer,
          isFanned ? styles.deckFanned : styles.deckSingle,
        )}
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
          {nextMountedKeys.map((key) => {
            const entry = visibleByKey.get(key)
            if (!entry) return null
            const { index, slot, item } = entry
            const isActive = slot === 0
            const isPromoted = isActive && promotedKey === key
            return (
              <div
                key={key}
                data-deck-slot={slot}
                data-deck-active={isActive ? "true" : "false"}
                aria-hidden={!isActive || undefined}
                inert={!isActive}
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
                  isPreviewOnly: slot === 2 || slot === -2,
                })}
              </div>
            )
          })}
          {hasPrev && (
            <button
              type="button"
              data-testid={tid.inboxDeckPrev}
              aria-label="Previous unread channel"
              onClick={() => {
                if (!settlingRef.current) animateToStep("prev")
              }}
              className="absolute inset-y-2 -left-7 z-20 w-7 cursor-pointer rounded-l-3xl bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          )}
          {hasNext && (
            <button
              type="button"
              data-testid={tid.inboxDeckNext}
              aria-label="Next unread channel"
              onClick={() => {
                if (!settlingRef.current) animateToStep("next")
              }}
              className="absolute inset-y-2 -right-7 z-20 w-7 cursor-pointer rounded-r-3xl bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          )}
        </div>
      </div>
      {isFanned && (
        <div
          data-testid={tid.inboxDeckDots}
          data-slot="inbox-deck-dots"
          aria-label={`Unread card ${clampedIndex + 1} of ${items.length}`}
          className="flex shrink-0 items-center justify-center pt-0.5 pb-2.5"
        >
          <div
            ref={dotsPillRef}
            onPointerDown={onScrubPointerDown}
            onPointerMove={onScrubPointerMove}
            onPointerUp={finishScrub}
            onPointerCancel={finishScrub}
            onClickCapture={onScrubClickCapture}
            className="inline-flex touch-none items-center gap-1.5 rounded-full bg-foreground/6 px-2.5 py-1.5 transition duration-150 motion-reduce:transition-none data-[scrubbing=true]:scale-105 data-[scrubbing=true]:bg-foreground/12 dark:bg-white/8 dark:data-[scrubbing=true]:bg-white/14"
          >
            {items.slice(dotWindow.start, dotWindow.end).map((item, offset) => {
              const index = dotWindow.start + offset
              const active = index === clampedIndex
              const edgeClipped =
                (offset === 0 && dotWindow.start > 0)
                || (offset === dotWindow.end - dotWindow.start - 1 && dotWindow.end < items.length)
              return (
                <button
                  key={getKey(item)}
                  type="button"
                  aria-label={`Unread channel ${index + 1} of ${items.length}`}
                  aria-current={active ? "true" : undefined}
                  onClick={() => {
                    if (settlingRef.current || index === clampedIndex) return
                    if (index === clampedIndex + 1) animateToStep("next")
                    else if (index === clampedIndex - 1) animateToStep("prev")
                    else onActiveIndexChange(index)
                  }}
                  className={cn(
                    "cursor-pointer rounded-full transition duration-200 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "size-1.5 scale-110 bg-foreground/85 dark:bg-white/90"
                      : edgeClipped
                        ? "size-1 bg-foreground/22 hover:bg-foreground/40 dark:bg-white/22 dark:hover:bg-white/40"
                        : "size-1.5 bg-foreground/25 hover:bg-foreground/45 dark:bg-white/25 dark:hover:bg-white/45",
                  )}
                />
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
