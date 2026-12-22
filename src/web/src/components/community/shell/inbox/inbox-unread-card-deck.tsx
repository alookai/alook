"use client"

import {
  useCallback,
  useContext,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { flushSync } from "react-dom"
import { InboxDeckStaggerContext, useAnimationFrameStage } from "@/hooks/use-deferred-mount"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { ArrowUp, Check } from "@/components/icons/lucide"
import { useCancelActiveSwipe } from "@/components/ui/swipe-container"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"
import {
  AXIS_RATIO,
  computeDotWindow,
  evaluateDeckGestureStart,
  FALLBACK_DECK_WIDTH_PX,
  hasActiveSelection,
  isInteractiveSwipeExclusion,
  isTouchLikePointer,
  prefersReducedMotion,
  resolveDeckSwipeAxis,
  rubberBandOffset,
  SETTLE_DURATION_MS,
  SWIPE_COMMIT_MAX_PX,
  SWIPE_COMMIT_RATIO,
  SWIPE_FLICK_DISTANCE_PX,
  SWIPE_FLICK_VELOCITY,
  SWIPE_UP_EXIT_Y_PX,
  SWIPE_UP_RESET_FALLBACK_MS,
  SWIPE_UP_SETTLE_DURATION_MS,
  SWIPE_UP_THRESHOLD_PX,
  swipeUpTranslateY,
  type DeckSwipeAxis,
} from "./inbox-deck-gesture"

type InboxDeckSwipeUpAction = {
  label: string
  onTrigger: () => void
}

type DeckSlotOffset = -3 | -2 | -1 | 0 | 1 | 2 | 3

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
  leadingCardOffset?: number
  itemLabel?: string
  activeSlotRef?: (node: HTMLDivElement | null) => void
  swipeUpAction?: InboxDeckSwipeUpAction | null
  className?: string
}

export function InboxUnreadCardDeck<T>({
  items,
  getKey,
  activeIndex,
  onActiveIndexChange,
  renderCard,
  promotedKey,
  leadingCardOffset = 0,
  itemLabel = "unread channel",
  activeSlotRef,
  swipeUpAction = null,
  className,
}: InboxUnreadCardDeckProps<T>) {
  const [entering, setEntering] = useState(true)
  const cancelParentSwipe = useCancelActiveSwipe()
  const viewportRef = useRef<HTMLDivElement>(null)
  const dotsPillRef = useRef<HTMLDivElement>(null)
  const suppressClickRef = useRef(false)
  const scrubSuppressClickRef = useRef(false)
  const settleTimerRef = useRef<number | null>(null)
  const settleCleanupRef = useRef<(() => void) | null>(null)
  const interactionBlurCleanupRef = useRef<(() => void) | null>(null)
  const pendingCommitRef = useRef<{ nextIndex: number; commit: () => void } | null>(null)
  const settlingRef = useRef(false)
  const exitingUpKeyRef = useRef<string | null>(null)
  const rafRef = useRef<number | null>(null)

  const scrubRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    active: boolean
    lastIndex: number
  } | null>(null)

  const gestureRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startTime: number
    canHorizontal: boolean
    canSwipeUp: boolean
    axis: DeckSwipeAxis
  } | null>(null)

  const clampedIndex = items.length > 0 ? Math.max(0, Math.min(activeIndex, items.length - 1)) : 0
  const activeItem = items[clampedIndex]
  const currentActiveKey = activeItem ? getKey(activeItem) : null
  const latestRef = useLatestRef({
    cancelParentSwipe,
    swipeUpAction,
    itemCount: items.length,
    activeKey: currentActiveKey,
  })
  const hasPrev = clampedIndex > 0
  const hasNext = clampedIndex < items.length - 1

  const applyVars = useCallback((vars: {
    frontX: number
    frontY?: number
    upP?: number
    nextP: number
    prevP: number
  }) => {
    const el = viewportRef.current
    if (!el) return
    el.style.setProperty("--deck-front-x", `${vars.frontX}px`)
    el.style.setProperty("--deck-front-y", `${vars.frontY ?? 0}px`)
    el.style.setProperty("--deck-up-p", `${vars.upP ?? 0}`)
    el.style.setProperty("--deck-next-p", `${vars.nextP}`)
    el.style.setProperty("--deck-prev-p", `${vars.prevP}`)
  }, [])

  const clearSettleResources = useCallback(() => {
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
  }, [])

  const watchTransformTransition = useCallback((
    slotEl: HTMLElement | null,
    onComplete: () => void,
    timeoutMs: number,
  ) => {
    if (slotEl) {
      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target !== slotEl || event.propertyName !== "transform") return
        onComplete()
      }
      slotEl.addEventListener("transitionend", onTransitionEnd)
      settleCleanupRef.current = () => {
        slotEl.removeEventListener("transitionend", onTransitionEnd)
      }
    }
    settleTimerRef.current = window.setTimeout(onComplete, timeoutMs)
  }, [])

  const resetDeckImmediate = useCallback(() => {
    pendingCommitRef.current = null
    exitingUpKeyRef.current = null
    clearSettleResources()
    settlingRef.current = false
    const el = viewportRef.current
    if (el) {
      el.setAttribute("data-deck-phase", "idle")
      el.removeAttribute("data-deck-commit")
      el.removeAttribute("data-deck-dir")
      el.removeAttribute("data-deck-up-armed")
    }
    applyVars({ frontX: 0, frontY: 0, upP: 0, nextP: 0, prevP: 0 })
  }, [applyVars, clearSettleResources])

  const detachInteractionBlurGuard = useCallback(() => {
    interactionBlurCleanupRef.current?.()
    interactionBlurCleanupRef.current = null
  }, [])

  const attachInteractionBlurGuard = useCallback(() => {
    if (interactionBlurCleanupRef.current) return
    if (typeof window === "undefined" || typeof document === "undefined") return
    const abortInFlightInteraction = () => {
      detachInteractionBlurGuard()
      if (gestureRef.current) {
        gestureRef.current = null
        resetDeckImmediate()
      }
      if (scrubRef.current) {
        scrubRef.current = null
        dotsPillRef.current?.removeAttribute("data-scrubbing")
      }
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") abortInFlightInteraction()
    }
    window.addEventListener("blur", abortInFlightInteraction)
    document.addEventListener("visibilitychange", onVisibilityChange)
    interactionBlurCleanupRef.current = () => {
      window.removeEventListener("blur", abortInFlightInteraction)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [detachInteractionBlurGuard, resetDeckImmediate])

  const syncInteractionBlurGuard = useCallback(() => {
    if (!gestureRef.current && !scrubRef.current) {
      detachInteractionBlurGuard()
    }
  }, [detachInteractionBlurGuard])

  const flushPendingSettle = useCallback((): number => {
    const pending = pendingCommitRef.current
    if (pending) {
      pendingCommitRef.current = null
      pending.commit()
      return pending.nextIndex
    }
    if (settlingRef.current) {
      resetDeckImmediate()
    }
    return clampedIndex
  }, [clampedIndex, resetDeckImmediate])

  const bindActiveSlotNode = useCallback((node: HTMLDivElement | null) => {
    activeSlotRef?.(node)
    if (node && exitingUpKeyRef.current !== null && exitingUpKeyRef.current !== currentActiveKey) {
      exitingUpKeyRef.current = null
      resetDeckImmediate()
    }
  }, [activeSlotRef, currentActiveKey, resetDeckImmediate])

  const bindViewport = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node
    if (!node) return

    let touchLock: {
      startX: number
      startY: number
      canHorizontal: boolean
      canSwipeUp: boolean
      axis: DeckSwipeAxis
    } | null = null

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || hasActiveSelection(event.target)) {
        touchLock = null
        return
      }
      const touch = event.touches[0]!
      const { canHorizontal, canSwipeUp } = evaluateDeckGestureStart({
        target: event.target,
        clientX: touch.clientX,
        root: node,
        itemCount: latestRef.current.itemCount,
        hasSwipeUpAction: Boolean(latestRef.current.swipeUpAction),
      })
      touchLock = canHorizontal || canSwipeUp
        ? { startX: touch.clientX, startY: touch.clientY, canHorizontal, canSwipeUp, axis: "pending" }
        : null
    }

    const onTouchMove = (event: TouchEvent) => {
      if (!touchLock || event.touches.length !== 1) return
      const touch = event.touches[0]!
      const dx = touch.clientX - touchLock.startX
      const dy = touch.clientY - touchLock.startY
      if (touchLock.axis === "pending") {
        const nextAxis = resolveDeckSwipeAxis(dx, dy, touchLock.canHorizontal, touchLock.canSwipeUp)
        if (nextAxis === "pending") {
          // If the gesture is already predominantly horizontal before lock distance, prevent vertical jitter early.
          if (touchLock.canHorizontal && Math.abs(dx) > 3 && Math.abs(dx) > Math.abs(dy) * AXIS_RATIO && event.cancelable) {
            event.preventDefault()
          }
          return
        }
        touchLock.axis = nextAxis
        if (nextAxis === "vertical-up") latestRef.current.cancelParentSwipe()
        else if (nextAxis === "vertical-down") return
      }
      if ((touchLock.axis === "horizontal" || touchLock.axis === "vertical-up") && event.cancelable) {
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
      detachInteractionBlurGuard()
      clearSettleResources()
      pendingCommitRef.current = null
      settlingRef.current = false
    }
  }, [clearSettleResources, detachInteractionBlurGuard, latestRef])

  const animateToStep = useCallback((
    direction: "next" | "prev" | "cancel",
    fromGesture = false,
    baseIndex = clampedIndex,
  ) => {
    setEntering(false)
    const el = viewportRef.current
    const measuredWidth = el?.clientWidth ?? 0
    const targetHasNext = baseIndex < items.length - 1
    const targetHasPrev = baseIndex > 0
    const nextIndex = direction === "next"
      ? baseIndex + 1
      : direction === "prev"
        ? baseIndex - 1
        : baseIndex

    if (direction === "next" && !targetHasNext) return
    if (direction === "prev" && !targetHasPrev) return

    if (direction === "cancel") {
      if (!el || measuredWidth === 0 || prefersReducedMotion()) {
        resetDeckImmediate()
        return
      }
      settlingRef.current = true
      el.setAttribute("data-deck-phase", "settling")
      el.removeAttribute("data-deck-commit")
      el.removeAttribute("data-deck-up-armed")
      applyVars({ frontX: 0, frontY: 0, upP: 0, nextP: 0, prevP: 0 })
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

    let completed = false
    const completeCommit = () => {
      if (completed) return
      completed = true
      if (pendingCommitRef.current?.commit === completeCommit) pendingCommitRef.current = null
      clearSettleResources()
      // Commit the new active index synchronously and clear CSS vars in the
      // exact same paint frame so the card stack never flashes back 1 frame.
      flushSync(() => {
        onActiveIndexChange(nextIndex)
      })
      resetDeckImmediate()
    }
    pendingCommitRef.current = { nextIndex, commit: completeCommit }

    const commitMotion = () => {
      if (completed) return
      el.setAttribute("data-deck-dir", direction)
      el.setAttribute("data-deck-commit", direction)
      applyVars(direction === "next" ? { frontX: -22, nextP: 1, prevP: 0 } : { frontX: 22, nextP: 0, prevP: 1 })
      const incomingSlot = el.querySelector<HTMLElement>(`[data-deck-slot="${direction === "next" ? "1" : "-1"}"]`)
      watchTransformTransition(incomingSlot, completeCommit, SETTLE_DURATION_MS + 60)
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
  }, [applyVars, clampedIndex, clearSettleResources, items.length, onActiveIndexChange, resetDeckImmediate, watchTransformTransition])

  const commitSwipeUp = useCallback(() => {
    const action = latestRef.current.swipeUpAction
    const el = viewportRef.current
    if (!action) {
      resetDeckImmediate()
      return
    }
    setEntering(false)
    if (!el || el.clientWidth === 0 || prefersReducedMotion()) {
      resetDeckImmediate()
      action.onTrigger()
      return
    }

    settlingRef.current = true
    const committedKey = latestRef.current.activeKey
    el.setAttribute("data-deck-phase", "settling")
    el.setAttribute("data-deck-commit", "up")
    el.removeAttribute("data-deck-up-armed")

    let completed = false
    const completeCommit = () => {
      if (completed) return
      completed = true
      if (pendingCommitRef.current?.commit === completeCommit) pendingCommitRef.current = null
      clearSettleResources()
      exitingUpKeyRef.current = committedKey
      action.onTrigger()
      if (latestRef.current.activeKey !== committedKey) {
        exitingUpKeyRef.current = null
        resetDeckImmediate()
        return
      }
      settleTimerRef.current = window.setTimeout(() => {
        if (exitingUpKeyRef.current === committedKey) {
          exitingUpKeyRef.current = null
          resetDeckImmediate()
        }
      }, SWIPE_UP_RESET_FALLBACK_MS)
    }

    pendingCommitRef.current = { nextIndex: clampedIndex, commit: completeCommit }
    applyVars({ frontX: 0, frontY: SWIPE_UP_EXIT_Y_PX, upP: 1, nextP: 0, prevP: 0 })
    watchTransformTransition(
      el.querySelector<HTMLElement>('[data-deck-slot="0"]'),
      completeCommit,
      SWIPE_UP_SETTLE_DURATION_MS + 60,
    )
  }, [applyVars, clampedIndex, clearSettleResources, latestRef, resetDeckImmediate, watchTransformTransition])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    suppressClickRef.current = false
    if (!isTouchLikePointer(event)) return
    if (hasActiveSelection(event.target)) return
    const root = viewportRef.current
    if (!root) return
    const { canHorizontal, canSwipeUp } = evaluateDeckGestureStart({
      target: event.target,
      clientX: event.clientX,
      root,
      itemCount: items.length,
      hasSwipeUpAction: Boolean(latestRef.current.swipeUpAction),
    })
    if (!canHorizontal && !canSwipeUp) return

    flushPendingSettle()

    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: event.timeStamp || Date.now(),
      canHorizontal,
      canSwipeUp,
      axis: "pending",
    }
    attachInteractionBlurGuard()
  }, [attachInteractionBlurGuard, flushPendingSettle, items.length, latestRef])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    if (hasActiveSelection(event.target)) {
      gestureRef.current = null
      syncInteractionBlurGuard()
      resetDeckImmediate()
      return
    }
    const dx = event.clientX - gesture.startX
    const dy = event.clientY - gesture.startY

    if (gesture.axis === "pending") {
      const nextAxis = resolveDeckSwipeAxis(dx, dy, gesture.canHorizontal, gesture.canSwipeUp)
      if (nextAxis === "pending") return
      gesture.axis = nextAxis
      if (nextAxis === "vertical-down") {
        gestureRef.current = null
        syncInteractionBlurGuard()
        return
      }
      suppressClickRef.current = true
      if (nextAxis === "vertical-up") latestRef.current.cancelParentSwipe()
      event.currentTarget.setPointerCapture?.(event.pointerId)
      viewportRef.current?.setAttribute("data-deck-phase", nextAxis === "vertical-up" ? "dragging-up" : "dragging")
    }

    if (gesture.axis === "vertical-up") {
      const el = viewportRef.current
      const upDistance = Math.max(0, -dy)
      const progress = Math.max(0, Math.min(1, upDistance / SWIPE_UP_THRESHOLD_PX))
      const armed = upDistance >= SWIPE_UP_THRESHOLD_PX
      el?.setAttribute("data-deck-up-armed", armed ? "true" : "false")
      applyVars({
        frontX: 0,
        frontY: swipeUpTranslateY(upDistance),
        upP: progress,
        nextP: 0,
        prevP: 0,
      })
      return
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
  }, [applyVars, hasNext, hasPrev, latestRef, resetDeckImmediate, syncInteractionBlurGuard])

  const finishGesture = useCallback((event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    gestureRef.current = null
    syncInteractionBlurGuard()
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    if (gesture.axis === "vertical-up") {
      const upDistance = Math.max(0, -(event.clientY - gesture.startY))
      if (!cancelled && upDistance >= SWIPE_UP_THRESHOLD_PX && latestRef.current.swipeUpAction) {
        commitSwipeUp()
      } else {
        animateToStep("cancel", true)
      }
      return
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
  }, [animateToStep, commitSwipeUp, hasNext, hasPrev, latestRef, syncInteractionBlurGuard])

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
      startY: event.clientY,
      active: false,
      lastIndex: clampedIndex,
    }
    attachInteractionBlurGuard()
  }, [attachInteractionBlurGuard, clampedIndex, items.length])

  const onScrubPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const scrub = scrubRef.current
    if (!scrub || scrub.pointerId !== event.pointerId) return
    if (!scrub.active) {
      const dx = Math.abs(event.clientX - scrub.startX)
      const dy = Math.abs(event.clientY - scrub.startY)
      if (dy >= 4 && dy > dx) {
        scrubRef.current = null
        syncInteractionBlurGuard()
        return
      }
      if (dx < 4) return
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
  }, [items.length, onActiveIndexChange, resetDeckImmediate, syncInteractionBlurGuard])

  const finishScrub = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const scrub = scrubRef.current
    if (!scrub || scrub.pointerId !== event.pointerId) return
    scrubRef.current = null
    syncInteractionBlurGuard()
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    dotsPillRef.current?.removeAttribute("data-scrubbing")
  }, [syncInteractionBlurGuard])

  const onScrubClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!scrubSuppressClickRef.current) return
    scrubSuppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }, [])

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (items.length <= 1) return
    if (isInteractiveSwipeExclusion(event.target)) return
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (event.key === "ArrowRight") {
      const currentIndex = flushPendingSettle()
      if (currentIndex < items.length - 1) {
        event.preventDefault()
        animateToStep("next", false, currentIndex)
      }
    } else if (event.key === "ArrowLeft") {
      const currentIndex = flushPendingSettle()
      if (currentIndex > 0) {
        event.preventDefault()
        animateToStep("prev", false, currentIndex)
      }
    }
  }, [animateToStep, flushPendingSettle, items.length])

  const staggerMount = useContext(InboxDeckStaggerContext)
  const { stage: mountStage } = useAnimationFrameStage("inbox-deck", 2, staggerMount)
  const [mountedKeys, setMountedKeys] = useState<string[]>([])
  const slots: Array<{ index: number; slot: DeckSlotOffset }> = []
  if (mountStage >= 2) {
    if (clampedIndex > 2 + leadingCardOffset) slots.push({ index: clampedIndex - 3, slot: -3 })
    if (clampedIndex > 1) slots.push({ index: clampedIndex - 2, slot: -2 })
  }
  if (clampedIndex > 0) slots.push({ index: clampedIndex - 1, slot: -1 })
  if (clampedIndex < items.length) slots.push({ index: clampedIndex, slot: 0 })
  if (clampedIndex + 1 < items.length) slots.push({ index: clampedIndex + 1, slot: 1 })
  if (mountStage >= 2) {
    if (clampedIndex + 2 < items.length) slots.push({ index: clampedIndex + 2, slot: 2 })
    if (clampedIndex + 3 < items.length) slots.push({ index: clampedIndex + 3, slot: 3 })
  }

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
  const stackFanDepth = Math.min(3, Math.max(0, items.length - 1))
  const fanDepth = Math.max(
    Math.min(3, clampedIndex),
    Math.min(3, Math.max(0, items.length - 1 - clampedIndex)),
  )
  const hiddenAfter = Math.max(0, items.length - 1 - clampedIndex - 2)
  const hiddenBefore = Math.max(0, clampedIndex - 2 - leadingCardOffset)
  const countedTotal = Math.max(0, items.length - leadingCardOffset)
  const isLeadingUtilityCard = leadingCardOffset > 0 && clampedIndex < leadingCardOffset
  const countedIndex = Math.max(1, clampedIndex + 1 - leadingCardOffset)
  const dotWindow = computeDotWindow(items.length, clampedIndex)

  return (
    <div
      data-testid={tid.inboxUnreadDeck}
      data-slot="inbox-unread-deck"
      data-fanned={isFanned ? "true" : "false"}
      data-fan-depth={String(stackFanDepth)}
      data-base-ui-swipe-ignore="x"
      className={cn(styles.deckRoot, "pointer-events-none relative flex min-h-0 flex-col overflow-visible", className)}
      onKeyDown={onKeyDown}
    >
      <div
        className={cn(
          "pointer-events-none relative flex min-h-0 flex-col overflow-visible",
          styles.deckContainer,
        )}
      >
        <div
          ref={bindViewport}
          data-deck-phase="idle"
          data-deck-entering={entering ? "true" : undefined}
          className={cn(styles.deckViewport, "pointer-events-none min-h-0 w-full shrink")}
          onAnimationEnd={(event) => {
            if (!entering) return
            const target = event.target as HTMLElement | null
            const slotAttr = target?.getAttribute("data-deck-slot")
            if (slotAttr !== null && Math.abs(Number(slotAttr)) >= fanDepth) {
              setEntering(false)
            }
          }}
          onPointerDown={(event) => {
            if (entering) setEntering(false)
            onPointerDown(event)
          }}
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
            const isRearRim = slot === 3 || slot === -3
            const isInteractivePeek = slot === 1 || slot === -1 || slot === 2 || slot === -2
            const tailCount = slot === 3 ? hiddenAfter : slot === -3 ? hiddenBefore : 0
            const hoverKey = slot === 1
              ? "next"
              : slot === -1
                ? "prev"
                : slot === 2
                  ? "next-2"
                  : slot === -2
                    ? "prev-2"
                    : null
            const activatePeek = () => {
              viewportRef.current?.removeAttribute("data-deck-hover")
              const currentIndex = flushPendingSettle()
              if (index === currentIndex) return
              if (index === currentIndex + 1) animateToStep("next", false, currentIndex)
              else if (index === currentIndex - 1) animateToStep("prev", false, currentIndex)
              else {
                setEntering(false)
                onActiveIndexChange(index)
              }
            }
            const handlePeekEnter = () => {
              if (hoverKey) viewportRef.current?.setAttribute("data-deck-hover", hoverKey)
            }
            const handlePeekLeave = () => {
              if (hoverKey && viewportRef.current?.getAttribute("data-deck-hover") === hoverKey) {
                viewportRef.current.removeAttribute("data-deck-hover")
              }
            }
            const peekTestId = slot === 1
              ? tid.inboxDeckNext
              : slot === -1
                ? tid.inboxDeckPrev
                : undefined
            const peekAriaLabel = leadingCardOffset > 0 && index < leadingCardOffset
              ? "Inbox triage suggestion"
              : slot === 1
                ? `Next ${itemLabel}`
                : slot === -1
                  ? `Previous ${itemLabel}`
                  : `${itemLabel[0]!.toUpperCase()}${itemLabel.slice(1)} ${index + 1 - leadingCardOffset} of ${countedTotal}`
            return (
              <div
                key={key}
                ref={isActive ? bindActiveSlotNode : undefined}
                data-deck-slot={slot}
                data-deck-active={isActive ? "true" : "false"}
                aria-hidden={isRearRim || undefined}
                inert={isRearRim || undefined}
                onMouseEnter={isInteractivePeek ? handlePeekEnter : undefined}
                onMouseLeave={isInteractivePeek ? handlePeekLeave : undefined}
                onClick={isInteractivePeek ? activatePeek : undefined}
                className={cn(
                  styles.deckSlot,
                  isActive
                    ? "pointer-events-auto"
                    : isInteractivePeek
                      ? "pointer-events-auto cursor-pointer select-none"
                      : "pointer-events-none select-none",
                  isPromoted && styles.deckCardPromote,
                )}
              >
                {isRearRim ? (
                  <div
                    data-slot={slot === 3 ? "inbox-deck-overflow-next" : "inbox-deck-overflow-prev"}
                    className={cn(
                      "flex h-full w-full flex-col items-stretch justify-start rounded-3xl text-left",
                      styles.deckTailCard,
                    )}
                  >
                    <span
                      className={cn(
                        "flex w-full items-center gap-2.5 border-b border-dashed border-current/15 px-4 pt-2 pb-1.5",
                        styles.deckTailHeader,
                        slot === -3 && "flex-row-reverse",
                      )}
                    >
                      <span
                        className={cn(
                          "font-brand shrink-0 text-lg font-semibold leading-none tracking-tight whitespace-nowrap",
                          styles.deckTailScript,
                        )}
                      >
                        and {tailCount} more
                      </span>
                    </span>
                  </div>
                ) : (
                  <>
                    <div
                      aria-hidden={isInteractivePeek || undefined}
                      inert={isInteractivePeek || undefined}
                      className={isInteractivePeek ? "pointer-events-none h-full w-full" : "h-full w-full"}
                    >
                      {(isActive || mountStage >= 2) ? renderCard(item, {
                        index,
                        slot,
                        isActive,
                        isPreviewOnly: slot === 2 || slot === -2 || (isActive && mountStage < 1),
                      }) : null}
                    </div>
                    {isInteractivePeek && (
                      <button
                        type="button"
                        data-testid={peekTestId}
                        aria-label={peekAriaLabel}
                        onMouseEnter={handlePeekEnter}
                        onMouseLeave={handlePeekLeave}
                        onClick={(event) => {
                          event.stopPropagation()
                          activatePeek()
                        }}
                        className="pointer-events-auto absolute inset-x-0 top-0 z-10 h-7 cursor-pointer rounded-t-3xl bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    )}
                  </>
                )}
              </div>
            )
          })}
          {swipeUpAction && (
            <div aria-hidden="true" data-slot="inbox-swipe-up-cue" className={styles.swipeUpCue}>
              <div
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs leading-none whitespace-nowrap",
                  styles.swipeUpCuePill,
                )}
              >
                <span className={cn("inline-flex items-center gap-1.5 font-medium", styles.swipeUpCueIdle)}>
                  <ArrowUp className="size-3.5 shrink-0" />
                  <span>{swipeUpAction.label}</span>
                </span>
                <span className={cn("items-center gap-1.5 font-semibold", styles.swipeUpCueArmed)}>
                  <Check className="size-3.5 shrink-0" />
                  <span>Release to mark read</span>
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
      <div className={cn("pointer-events-none flex min-h-7 shrink-0 items-center justify-center gap-2 pt-1.5 pb-0.5", styles.deckDotsRow)}>
        {items.length > 0 && (
            <div
              data-testid={tid.inboxDeckDots}
              data-slot="inbox-deck-dots"
              aria-label={isLeadingUtilityCard
                ? `Inbox triage suggestion, ${countedTotal} unread ${countedTotal === 1 ? "card" : "cards"}`
                : `${itemLabel === "unread channel" ? "Unread card" : "Marked card"} ${countedIndex} of ${countedTotal}`}
              className="pointer-events-auto flex shrink-0 items-center"
            >
              <div
                ref={dotsPillRef}
                onPointerDown={onScrubPointerDown}
                onPointerMove={onScrubPointerMove}
                onPointerUp={finishScrub}
                onPointerCancel={finishScrub}
                onLostPointerCapture={(event) => {
                  if (event.target === event.currentTarget) finishScrub(event)
                }}
                onClickCapture={onScrubClickCapture}
                className={cn(
                  "relative isolate inline-flex h-5 touch-pan-y items-center gap-1.5 rounded-full px-2.5 transition duration-150 after:absolute after:-inset-x-2 after:-inset-y-1.5 after:-z-10 motion-reduce:transition-none data-[scrubbing=true]:scale-105",
                  styles.floatingPill,
                )}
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
                      aria-label={leadingCardOffset > 0 && index < leadingCardOffset
                        ? "Inbox triage suggestion"
                        : `${itemLabel[0]!.toUpperCase()}${itemLabel.slice(1)} ${index + 1 - leadingCardOffset} of ${countedTotal}`}
                      aria-current={active ? "true" : undefined}
                      onClick={() => {
                        const currentIndex = flushPendingSettle()
                        if (index === currentIndex) return
                        if (index === currentIndex + 1) animateToStep("next", false, currentIndex)
                        else if (index === currentIndex - 1) animateToStep("prev", false, currentIndex)
                        else onActiveIndexChange(index)
                      }}
                      className={cn(
                        "relative z-10 cursor-pointer rounded-full transition duration-200 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "size-1.5 scale-115 bg-foreground/85 dark:bg-white/90"
                          : edgeClipped
                            ? "size-1 bg-foreground/25 hover:bg-foreground/45 dark:bg-white/25 dark:hover:bg-white/45"
                            : "size-1.5 bg-foreground/28 hover:bg-foreground/50 dark:bg-white/28 dark:hover:bg-white/50",
                      )}
                    />
                  )
                })}
                {countedTotal > 3 && !isLeadingUtilityCard && (
                  <span
                    aria-hidden="true"
                    className="ml-1 text-xs font-medium leading-none tabular-nums text-muted-foreground"
                  >
                    {countedIndex}/{countedTotal}
                  </span>
                )}
              </div>
            </div>
          )}
      </div>
    </div>
  )
}
