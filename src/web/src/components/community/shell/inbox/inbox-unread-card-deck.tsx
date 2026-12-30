"use client"

import {
  useCallback, useContext, useRef, useState, type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react"
import { community_shell_inbox_mark_read } from "#paraglide/messages/community_shell_inbox_mark_read"
import { community_shell_inbox_release_mark_read } from "#paraglide/messages/community_shell_inbox_release_mark_read"
import { flushSync } from "react-dom"
import { InboxDeckStaggerContext, useAnimationFrameStage } from "@/hooks/use-deferred-mount"
import { prefersReducedMotion } from "@/hooks/community/use-inbox-card-exit"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { ArrowUp, Check } from "@/components/icons/lucide"
import { useCancelActiveSwipe } from "@/components/ui/swipe-container"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"
import {
  attachDeckBlurGuard,
  attachDeckTouchLockListeners,
  computeDotWindow,
  computeHorizontalDragState,
  computeVisibleDeckSlots,
  evaluateDeckGestureStart,
  eventTimeMs,
  FALLBACK_DECK_WIDTH_PX,
  hasActiveSelection,
  isHorizontalSwipeCommitted,
  isInteractiveSwipeExclusion,
  isSwipeUpBlockedByContext,
  isSwipeUpCommitted,
  isTouchLikePointer,
  reconcileMountedKeys,
  resolveDeckPeekMeta,
  resolveDeckSwipeAxis,
  resolveSwipeUpReleaseVelocity,
  SETTLE_DURATION_MS,
  SWIPE_UP_EXIT_Y_PX,
  SWIPE_UP_RESET_FALLBACK_MS,
  SWIPE_UP_SETTLE_DURATION_MS,
  SWIPE_UP_THRESHOLD_PX,
  swipeUpTranslateY,
  UP_AXIS_LOCK_PX,
  watchDeckTransformTransition,
  type DeckGestureState,
  type DeckSlotOffset,
} from "./inbox-deck-gesture"

const SWIPE_UP_CUE_PILL_CLASS =
  "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs leading-none whitespace-nowrap"
const DECK_PEEK_VISUAL_CLASS = cn("pointer-events-none h-full w-full", styles.deckSlotVisual)
const DECK_PEEK_BUTTON_CLASS = cn(
  "pointer-events-auto absolute inset-x-0 top-0 z-10 h-7 cursor-pointer rounded-t-3xl bg-transparent",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
)

type PendingDeckCommit =
  | { kind: "step"; nextIndex: number; commit: () => void }
  | {
    kind: "swipe-up"
    committedKey: string | null
    commit: () => void
    cancel: () => void
    flushOnUnmount: () => void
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
  itemLabel?: string
  activeSlotRef?: (node: HTMLDivElement | null) => void
  onSwipeUpAction?: (() => void) | null
  className?: string
}

export function InboxUnreadCardDeck<T>({
  items,
  getKey,
  activeIndex,
  onActiveIndexChange,
  renderCard,
  promotedKey,
  itemLabel = "unread channel",
  activeSlotRef,
  onSwipeUpAction = null,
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
  const pendingCommitRef = useRef<PendingDeckCommit | null>(null)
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

  const gestureRef = useRef<DeckGestureState | null>(null)

  const clampedIndex = items.length > 0 ? Math.max(0, Math.min(activeIndex, items.length - 1)) : 0
  const activeItem = items[clampedIndex]
  const currentActiveKey = activeItem ? getKey(activeItem) : null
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
    settleCleanupRef.current = watchDeckTransformTransition(slotEl, onComplete)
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
      el.removeAttribute("data-deck-commit-source")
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
    interactionBlurCleanupRef.current = attachDeckBlurGuard(() => {
      detachInteractionBlurGuard()
      if (gestureRef.current) {
        gestureRef.current = null
        resetDeckImmediate()
      }
      if (scrubRef.current) {
        scrubRef.current = null
        dotsPillRef.current?.removeAttribute("data-scrubbing")
      }
    })
  }, [detachInteractionBlurGuard, resetDeckImmediate])

  const syncInteractionBlurGuard = useCallback(() => {
    if (!gestureRef.current && !scrubRef.current) {
      detachInteractionBlurGuard()
    }
  }, [detachInteractionBlurGuard])

  const flushPendingSettle = useCallback((): number | null => {
    const pending = pendingCommitRef.current
    if (pending) {
      pendingCommitRef.current = null
      pending.commit()
      return pending.kind === "step" ? pending.nextIndex : null
    }
    if (exitingUpKeyRef.current !== null) return null
    if (settlingRef.current) {
      resetDeckImmediate()
    }
    return clampedIndex
  }, [clampedIndex, resetDeckImmediate])

  const bindActiveSlotNode = useCallback((node: HTMLDivElement | null) => {
    activeSlotRef?.(node)
    if (!node) return
    if (gestureRef.current?.axis === "vertical-up" && gestureRef.current.activeKey !== currentActiveKey) {
      const stale = gestureRef.current
      gestureRef.current = null
      syncInteractionBlurGuard()
      if (viewportRef.current?.hasPointerCapture?.(stale.pointerId)) {
        viewportRef.current.releasePointerCapture?.(stale.pointerId)
      }
      resetDeckImmediate()
    }
    if (exitingUpKeyRef.current !== null && exitingUpKeyRef.current !== currentActiveKey) {
      const pending = pendingCommitRef.current
      if (pending?.kind === "swipe-up" && pending.committedKey === exitingUpKeyRef.current) {
        pending.cancel()
      } else {
        exitingUpKeyRef.current = null
        resetDeckImmediate()
      }
    }
  }, [activeSlotRef, currentActiveKey, resetDeckImmediate, syncInteractionBlurGuard])

  const animateToStep = useCallback((
    direction: "next" | "prev" | "cancel",
    fromGesture = false,
    baseIndex = clampedIndex,
  ) => {
    clearSettleResources()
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
    pendingCommitRef.current = { kind: "step", nextIndex, commit: completeCommit }

    const commitMotion = () => {
      if (completed) return
      el.setAttribute("data-deck-dir", direction)
      el.setAttribute("data-deck-commit", direction)
      el.setAttribute("data-deck-commit-source", fromGesture ? "drag" : "step")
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

  const cancelActiveGesture = useCallback(() => {
    const activeGesture = gestureRef.current
    if (!activeGesture) return
    gestureRef.current = null
    syncInteractionBlurGuard()
    const el = viewportRef.current
    if (el?.hasPointerCapture?.(activeGesture.pointerId)) {
      el.releasePointerCapture?.(activeGesture.pointerId)
    }
    if (activeGesture.axis === "horizontal" || activeGesture.axis === "vertical-up") {
      animateToStep("cancel", true)
    }
  }, [animateToStep, syncInteractionBlurGuard])

  const latestRef = useLatestRef({
    cancelParentSwipe,
    cancelActiveGesture,
    onSwipeUpAction,
    itemCount: items.length,
    activeKey: currentActiveKey,
  })

  const bindViewport = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node
    if (!node) return
    if (!node.hasAttribute("data-deck-phase")) {
      node.setAttribute("data-deck-phase", "idle")
    }
    const detachTouchLock = attachDeckTouchLockListeners(node, () => ({
      itemCount: latestRef.current.itemCount,
      activeKey: latestRef.current.activeKey,
      hasSwipeUpAction: Boolean(latestRef.current.onSwipeUpAction),
      isExitingUp: exitingUpKeyRef.current !== null,
      cancelParentSwipe: latestRef.current.cancelParentSwipe,
      cancelActiveGesture: latestRef.current.cancelActiveGesture,
    }))
    return () => {
      detachTouchLock()
      detachInteractionBlurGuard()
      const pending = pendingCommitRef.current
      pendingCommitRef.current = null
      clearSettleResources()
      settlingRef.current = false
      exitingUpKeyRef.current = null
      if (pending?.kind === "swipe-up") {
        pending.flushOnUnmount()
      }
    }
  }, [clearSettleResources, detachInteractionBlurGuard, latestRef])

  const commitSwipeUp = useCallback((committedKey: string | null, action: () => void) => {
    clearSettleResources()
    const el = viewportRef.current
    setEntering(false)
    if (!el || el.clientWidth === 0 || prefersReducedMotion()) {
      resetDeckImmediate()
      action()
      return
    }

    settlingRef.current = true
    exitingUpKeyRef.current = committedKey
    el.setAttribute("data-deck-phase", "settling")
    el.setAttribute("data-deck-commit", "up")
    el.removeAttribute("data-deck-up-armed")

    let settled = false
    const cancelCommit = () => {
      if (settled) return
      settled = true
      if (pendingCommitRef.current?.commit === completeCommit) pendingCommitRef.current = null
      clearSettleResources()
      exitingUpKeyRef.current = null
      resetDeckImmediate()
    }
    const flushOnUnmount = () => {
      if (settled) return
      settled = true
      action()
    }
    const completeCommit = () => {
      if (settled) return
      settled = true
      if (pendingCommitRef.current?.commit === completeCommit) pendingCommitRef.current = null
      clearSettleResources()
      if (latestRef.current.activeKey !== committedKey) {
        exitingUpKeyRef.current = null
        resetDeckImmediate()
        return
      }
      action()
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

    pendingCommitRef.current = {
      kind: "swipe-up",
      committedKey,
      commit: completeCommit,
      cancel: cancelCommit,
      flushOnUnmount,
    }
    applyVars({ frontX: 0, frontY: SWIPE_UP_EXIT_Y_PX, upP: 1, nextP: 0, prevP: 0 })
    watchTransformTransition(
      el.querySelector<HTMLElement>('[data-deck-slot="0"]'),
      completeCommit,
      SWIPE_UP_SETTLE_DURATION_MS + 60,
    )
  }, [applyVars, clearSettleResources, latestRef, resetDeckImmediate, watchTransformTransition])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    suppressClickRef.current = false
    if (!event.isPrimary) {
      cancelActiveGesture()
      return
    }
    if (!isTouchLikePointer(event)) return
    if (exitingUpKeyRef.current !== null || hasActiveSelection(event.target)) return
    const root = viewportRef.current
    if (!root) return
    const { canHorizontal, canSwipeUp } = evaluateDeckGestureStart({
      target: event.target,
      clientX: event.clientX,
      root,
      itemCount: items.length,
      hasSwipeUpAction: Boolean(latestRef.current.onSwipeUpAction),
    })
    if (!canHorizontal && !canSwipeUp) return

    if (flushPendingSettle() === null) return

    const now = eventTimeMs(event)
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: now,
      lastMoveY: event.clientY,
      lastMoveTime: now,
      releaseVelocity: 0,
      activeKey: latestRef.current.activeKey,
      canHorizontal,
      canSwipeUp,
      axis: "pending",
    }
    attachInteractionBlurGuard()
  }, [attachInteractionBlurGuard, cancelActiveGesture, flushPendingSettle, items.length, latestRef])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    if (hasActiveSelection(event.target)) {
      gestureRef.current = null
      syncInteractionBlurGuard()
      resetDeckImmediate()
      return
    }
    const now = eventTimeMs(event)
    const dx = event.clientX - gesture.startX
    const dy = event.clientY - gesture.startY
    const swipeUpStillValid = latestRef.current.activeKey === gesture.activeKey
      && Boolean(latestRef.current.onSwipeUpAction)

    if (gesture.axis === "vertical-up" && !swipeUpStillValid) {
      gestureRef.current = null
      syncInteractionBlurGuard()
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }
      resetDeckImmediate()
      return
    }

    if (gesture.axis === "pending") {
      if (gesture.canSwipeUp && !swipeUpStillValid) {
        gesture.canSwipeUp = false
        if (!gesture.canHorizontal) {
          gestureRef.current = null
          syncInteractionBlurGuard()
          return
        }
      }
      const root = viewportRef.current
      const canLockUp = gesture.canSwipeUp && Boolean(root) && !isSwipeUpBlockedByContext(root!)
      const nextAxis = resolveDeckSwipeAxis(dx, dy, gesture.canHorizontal, canLockUp)
      if (nextAxis === "pending") return
      gesture.axis = nextAxis
      if (nextAxis === "vertical-down") {
        gestureRef.current = null
        syncInteractionBlurGuard()
        return
      }
      suppressClickRef.current = true
      if (nextAxis === "vertical-up") latestRef.current.cancelParentSwipe()
      viewportRef.current?.setAttribute(
        "data-deck-phase",
        nextAxis === "vertical-up" ? "dragging-up" : "dragging",
      )
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId)
      } catch {
        // Synthetic or already-released pointers reject capture; drag tracking still continues safely.
      }
    }

    if (gesture.axis === "vertical-up") {
      const dt = now - gesture.lastMoveTime
      if (dt > 0) {
        gesture.releaseVelocity = (gesture.lastMoveY - event.clientY) / dt
        gesture.lastMoveY = event.clientY
        gesture.lastMoveTime = now
      }
      const el = viewportRef.current
      const upDistance = Math.max(0, -dy - UP_AXIS_LOCK_PX)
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
    const drag = computeHorizontalDragState({
      dx,
      width: el?.clientWidth || FALLBACK_DECK_WIDTH_PX,
      hasNext,
      hasPrev,
    })
    if (drag.dir) el?.setAttribute("data-deck-dir", drag.dir)
    else el?.removeAttribute("data-deck-dir")
    applyVars({ frontX: drag.frontX, nextP: drag.nextP, prevP: drag.prevP })
  }, [applyVars, hasNext, hasPrev, latestRef, resetDeckImmediate, syncInteractionBlurGuard])

  const finishGesture = useCallback((event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    gestureRef.current = null
    syncInteractionBlurGuard()
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    const now = eventTimeMs(event)
    if (gesture.axis === "vertical-up") {
      const action = latestRef.current.onSwipeUpAction
      if (latestRef.current.activeKey !== gesture.activeKey || !action) {
        resetDeckImmediate()
        return
      }
      const upDistance = Math.max(0, -(event.clientY - gesture.startY) - UP_AXIS_LOCK_PX)
      const elapsedMs = Math.max(1, now - gesture.startTime)
      const releaseVelocity = resolveSwipeUpReleaseVelocity(gesture, event.clientY, now)
      if (!cancelled && isSwipeUpCommitted({ upDistance, elapsedMs, releaseVelocity })) {
        commitSwipeUp(gesture.activeKey, action)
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
    const committed = isHorizontalSwipeCommitted({
      dx,
      elapsedMs: now - gesture.startTime,
      width: viewportRef.current?.clientWidth || FALLBACK_DECK_WIDTH_PX,
    })

    if (committed && dx < 0 && hasNext) {
      animateToStep("next", true)
    } else if (committed && dx > 0 && hasPrev) {
      animateToStep("prev", true)
    } else {
      animateToStep("cancel", true)
    }
  }, [animateToStep, commitSwipeUp, hasNext, hasPrev, latestRef, resetDeckImmediate, syncInteractionBlurGuard])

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
      if (currentIndex !== null && currentIndex < items.length - 1) {
        event.preventDefault()
        animateToStep("next", false, currentIndex)
      }
    } else if (event.key === "ArrowLeft") {
      const currentIndex = flushPendingSettle()
      if (currentIndex !== null && currentIndex > 0) {
        event.preventDefault()
        animateToStep("prev", false, currentIndex)
      }
    }
  }, [animateToStep, flushPendingSettle, items.length])

  const staggerMount = useContext(InboxDeckStaggerContext)
  const { stage: mountStage } = useAnimationFrameStage("inbox-deck", 2, staggerMount)
  const [mountedKeys, setMountedKeys] = useState<string[]>([])
  const {
    visibleByKey,
    visibleOrder,
    isFanned,
    stackFanDepth,
    fanDepth,
    hiddenAfter,
    hiddenBefore,
    countedTotal,
    countedIndex,
  } = computeVisibleDeckSlots({
    items,
    getKey,
    clampedIndex,
    mountStage,
  })

  const { nextMountedKeys, changed: mountedKeysChanged } = reconcileMountedKeys(
    mountedKeys,
    visibleByKey,
    visibleOrder,
  )
  if (mountedKeysChanged) {
    setMountedKeys(nextMountedKeys)
  }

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
          onLostPointerCapture={(event) => {
            if (event.target === event.currentTarget) finishGesture(event, true)
          }}
          onClickCapture={onClickCapture}
        >
          {nextMountedKeys.map((key) => {
            const entry = visibleByKey.get(key)
            if (!entry) return null
            const { index, slot, item } = entry
            const isActive = slot === 0
            const isPromoted = isActive && promotedKey === key
            const { isRearRim, isInteractivePeek, tailCount, hoverKey, peekAriaLabel } = resolveDeckPeekMeta({
              slot,
              index,
              itemLabel,
              countedTotal,
              hiddenAfter,
              hiddenBefore,
            })
            const activatePeek = () => {
              viewportRef.current?.removeAttribute("data-deck-hover")
              const currentIndex = flushPendingSettle()
              if (currentIndex === null || index === currentIndex) return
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
                      className={isInteractivePeek ? DECK_PEEK_VISUAL_CLASS : "h-full w-full"}
                    >
                      {(isActive || mountStage >= 2) ? renderCard(item, {
                        index,
                        slot,
                        isActive,
                        isPreviewOnly: !isActive || mountStage < 1,
                      }) : null}
                    </div>
                    {isInteractivePeek && (
                      <button
                        type="button"
                        data-testid={peekTestId}
                        aria-label={peekAriaLabel}
                        onClick={(event) => {
                          event.stopPropagation()
                          activatePeek()
                        }}
                        className={DECK_PEEK_BUTTON_CLASS}
                      />
                    )}
                  </>
                )}
              </div>
            )
          })}
          {onSwipeUpAction && (
            <div aria-hidden="true" data-slot="inbox-swipe-up-cue" className={styles.swipeUpCue}>
              <div
                className={cn(
                  SWIPE_UP_CUE_PILL_CLASS,
                  "font-medium",
                  styles.swipeUpCuePill,
                  styles.swipeUpCueIdle,
                )}
              >
                <ArrowUp className="size-3.5 shrink-0" />
                <span>{community_shell_inbox_mark_read()}</span>
              </div>
              <div
                className={cn(
                  SWIPE_UP_CUE_PILL_CLASS,
                  "font-semibold",
                  styles.swipeUpCuePill,
                  styles.swipeUpCueArmed,
                )}
              >
                <Check className="size-3.5 shrink-0" />
                <span>{community_shell_inbox_release_mark_read()}</span>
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
              aria-label={`${itemLabel === "unread channel" ? "Unread card" : "Marked card"} ${countedIndex} of ${countedTotal}`}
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
                      aria-label={`${itemLabel[0]!.toUpperCase()}${itemLabel.slice(1)} ${index + 1} of ${countedTotal}`}
                      aria-current={active ? "true" : undefined}
                      onClick={() => {
                        const currentIndex = flushPendingSettle()
                        if (currentIndex === null || index === currentIndex) return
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
                {countedTotal > 3 && (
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
