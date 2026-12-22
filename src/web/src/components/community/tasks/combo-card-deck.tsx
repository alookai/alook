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
import { useCancelActiveSwipe } from "@/components/ui/swipe-container"
import { prefersReducedMotion } from "@/hooks/community/use-inbox-card-exit"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { cn } from "@/lib/utils"
import {
  attachDeckTouchLockListeners,
  computeHorizontalDragState,
  evaluateDeckGestureStart,
  FALLBACK_DECK_WIDTH_PX,
  hasActiveSelection,
  isHorizontalSwipeCommitted,
  isInteractiveSwipeExclusion,
  isTouchLikePointer,
  resolveDeckSwipeAxis,
  SETTLE_DURATION_MS,
  type DeckSwipeAxis,
} from "../shell/inbox/inbox-deck-gesture"
import styles from "./combo-deck.module.css"

export type ActiveSessionsComboCard = "live" | "tasks"

const CARDS: readonly ActiveSessionsComboCard[] = ["live", "tasks"]

type PendingCommit = { nextIndex: number; commit: () => void }

function DeckCardSlot({
  card, slot, label, onFocusBack, onHoverPeek, children,
}: {
  card: ActiveSessionsComboCard
  slot: -1 | 0 | 1
  label: string
  onFocusBack: () => void
  onHoverPeek: (hover: "next" | "prev" | null) => void
  children: ReactNode
}) {
  const isBack = slot !== 0
  const hoverKey = slot === 1 ? "next" : slot === -1 ? "prev" : null
  return (
    <div
      data-slot="combo-deck-slot"
      data-deck-card={card}
      data-deck-slot={String(slot)}
      data-deck-role={isBack ? "back" : "front"}
      className={styles.comboDeckSlot}
    >
      <article data-slot="combo-deck-card" data-testid={`combo-card-${card}`} className={styles.comboDeckCard}>
        <div
          className="flex min-h-0 flex-1 flex-col"
          aria-hidden={isBack || undefined}
          inert={isBack || undefined}
        >
          {children}
        </div>
        <span aria-hidden="true" className={styles.comboDeckBackScrim} />
        <button
          type="button"
          data-testid={`combo-deck-peek-${card}`}
          aria-label={label}
          aria-hidden={!isBack || undefined}
          tabIndex={isBack ? 0 : -1}
          onClick={onFocusBack}
          onMouseEnter={() => { if (hoverKey) onHoverPeek(hoverKey) }}
          onMouseLeave={() => { if (hoverKey) onHoverPeek(null) }}
          className={cn(
            "absolute inset-0 z-30 rounded-2xl bg-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
            isBack ? "cursor-pointer" : "pointer-events-none",
          )}
        />
      </article>
    </div>
  )
}

export function ComboCardDeck({
  initialCard = "live",
  renderLive,
  renderTasks,
}: {
  initialCard?: ActiveSessionsComboCard
  renderLive: (role: "front" | "back") => ReactNode
  renderTasks: (role: "front" | "back") => ReactNode
}) {
  const [activeIndex, setActiveIndex] = useState<number>(() => (initialCard === "tasks" ? 1 : 0))
  const [entering, setEntering] = useState(true)
  const cancelParentSwipe = useCancelActiveSwipe()
  const viewportRef = useRef<HTMLDivElement>(null)
  const suppressClickRef = useRef(false)
  const settleTimerRef = useRef<number | null>(null)
  const settleCleanupRef = useRef<(() => void) | null>(null)
  const blurCleanupRef = useRef<(() => void) | null>(null)
  const pendingCommitRef = useRef<PendingCommit | null>(null)
  const settlingRef = useRef(false)
  const rafRef = useRef<number | null>(null)
  const gestureRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startTime: number
    axis: DeckSwipeAxis
  } | null>(null)

  const hasPrev = activeIndex > 0
  const hasNext = activeIndex < CARDS.length - 1
  const frontCard = CARDS[activeIndex] ?? "live"

  const applyVars = useCallback((vars: { frontX: number; nextP: number; prevP: number }) => {
    const el = viewportRef.current
    if (!el) return
    el.style.setProperty("--deck-front-x", `${vars.frontX}px`)
    el.style.setProperty("--deck-next-p", `${vars.nextP}`)
    el.style.setProperty("--deck-prev-p", `${vars.prevP}`)
  }, [])

  const clearSettleResources = useCallback(() => {
    settleCleanupRef.current?.()
    settleCleanupRef.current = null
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const resetDeckImmediate = useCallback(() => {
    pendingCommitRef.current = null
    clearSettleResources()
    settlingRef.current = false
    const el = viewportRef.current
    if (el) {
      el.setAttribute("data-deck-phase", "idle")
      el.removeAttribute("data-deck-commit")
      el.removeAttribute("data-deck-dir")
    }
    applyVars({ frontX: 0, nextP: 0, prevP: 0 })
  }, [applyVars, clearSettleResources])

  const detachBlurGuard = useCallback(() => {
    blurCleanupRef.current?.()
    blurCleanupRef.current = null
  }, [])

  const attachBlurGuard = useCallback(() => {
    if (blurCleanupRef.current || typeof window === "undefined" || typeof document === "undefined") return
    const abort = () => {
      detachBlurGuard()
      if (gestureRef.current) {
        gestureRef.current = null
        resetDeckImmediate()
      }
    }
    const onVisibilityChange = () => { if (document.visibilityState === "hidden") abort() }
    window.addEventListener("blur", abort)
    document.addEventListener("visibilitychange", onVisibilityChange)
    blurCleanupRef.current = () => {
      window.removeEventListener("blur", abort)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [detachBlurGuard, resetDeckImmediate])

  const flushPendingSettle = useCallback((): number => {
    const pending = pendingCommitRef.current
    if (pending) {
      pendingCommitRef.current = null
      pending.commit()
      return pending.nextIndex
    }
    if (settlingRef.current) resetDeckImmediate()
    return activeIndex
  }, [activeIndex, resetDeckImmediate])

  const animateToStep = useCallback((
    direction: "next" | "prev" | "cancel",
    fromGesture = false,
    baseIndex = activeIndex,
  ) => {
    clearSettleResources()
    setEntering(false)
    const el = viewportRef.current
    const measuredWidth = el?.clientWidth ?? 0
    const nextIndex = direction === "next" ? baseIndex + 1 : direction === "prev" ? baseIndex - 1 : baseIndex

    if (direction === "next" && baseIndex >= CARDS.length - 1) return
    if (direction === "prev" && baseIndex <= 0) return

    if (direction === "cancel") {
      if (!el || measuredWidth === 0 || prefersReducedMotion()) {
        resetDeckImmediate()
        return
      }
      settlingRef.current = true
      el.setAttribute("data-deck-phase", "settling")
      el.removeAttribute("data-deck-commit")
      applyVars({ frontX: 0, nextP: 0, prevP: 0 })
      settleTimerRef.current = window.setTimeout(resetDeckImmediate, SETTLE_DURATION_MS)
      return
    }

    if (!el || measuredWidth === 0 || prefersReducedMotion()) {
      resetDeckImmediate()
      setActiveIndex(nextIndex)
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
      flushSync(() => setActiveIndex(nextIndex))
      resetDeckImmediate()
    }
    pendingCommitRef.current = { nextIndex, commit: completeCommit }

    const commitMotion = () => {
      if (completed) return
      el.setAttribute("data-deck-dir", direction)
      el.setAttribute("data-deck-commit", direction)
      applyVars(direction === "next" ? { frontX: -22, nextP: 1, prevP: 0 } : { frontX: 22, nextP: 0, prevP: 1 })
      const incoming = el.querySelector<HTMLElement>(`[data-deck-slot="${direction === "next" ? "1" : "-1"}"]`)
      if (incoming) {
        const onEnd = (ev: TransitionEvent) => {
          if (ev.target !== incoming || ev.propertyName !== "transform") return
          completeCommit()
        }
        incoming.addEventListener("transitionend", onEnd)
        settleCleanupRef.current = () => incoming.removeEventListener("transitionend", onEnd)
      }
      settleTimerRef.current = window.setTimeout(completeCommit, SETTLE_DURATION_MS + 60)
    }

    if (!fromGesture) {
      applyVars({ frontX: 0, nextP: 0, prevP: 0 })
      void el.offsetWidth
      rafRef.current = window.requestAnimationFrame(() => { rafRef.current = null; commitMotion() })
    } else {
      commitMotion()
    }
  }, [activeIndex, applyVars, clearSettleResources, resetDeckImmediate])

  const cancelActiveGesture = useCallback(() => {
    const active = gestureRef.current
    if (!active) return
    gestureRef.current = null
    detachBlurGuard()
    if (viewportRef.current?.hasPointerCapture?.(active.pointerId)) {
      viewportRef.current.releasePointerCapture?.(active.pointerId)
    }
    if (active.axis === "horizontal") animateToStep("cancel", true)
  }, [animateToStep, detachBlurGuard])

  const latestRef = useLatestRef({ cancelParentSwipe, cancelActiveGesture, activeKey: frontCard })

  const bindViewportRef = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node
    if (!node) return
    const detachTouchLock = attachDeckTouchLockListeners(node, () => ({
      itemCount: CARDS.length,
      activeKey: latestRef.current.activeKey,
      hasSwipeUpAction: false,
      isExitingUp: false,
      cancelParentSwipe: latestRef.current.cancelParentSwipe,
      cancelActiveGesture: latestRef.current.cancelActiveGesture,
    }))
    return () => {
      detachTouchLock()
      detachBlurGuard()
      pendingCommitRef.current = null
      clearSettleResources()
      settlingRef.current = false
    }
  }, [clearSettleResources, detachBlurGuard, latestRef])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    suppressClickRef.current = false
    if (!event.isPrimary) {
      cancelActiveGesture()
      return
    }
    if (!isTouchLikePointer(event) || hasActiveSelection(event.target)) return
    const root = viewportRef.current
    if (!root) return
    const { canHorizontal } = evaluateDeckGestureStart({
      target: event.target,
      clientX: event.clientX,
      root,
      itemCount: CARDS.length,
      hasSwipeUpAction: false,
    })
    if (!canHorizontal) return
    if (entering) setEntering(false)
    flushPendingSettle()
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: event.timeStamp || Date.now(),
      axis: "pending",
    }
    attachBlurGuard()
  }, [attachBlurGuard, cancelActiveGesture, entering, flushPendingSettle])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    if (hasActiveSelection(event.target)) {
      gestureRef.current = null
      detachBlurGuard()
      resetDeckImmediate()
      return
    }
    const dx = event.clientX - gesture.startX
    const dy = event.clientY - gesture.startY
    if (gesture.axis === "pending") {
      const nextAxis = resolveDeckSwipeAxis(dx, dy, true, false)
      if (nextAxis === "pending") return
      gesture.axis = nextAxis
      if (nextAxis !== "horizontal") {
        gestureRef.current = null
        detachBlurGuard()
        return
      }
      suppressClickRef.current = true
      latestRef.current.cancelParentSwipe()
      event.currentTarget.setPointerCapture?.(event.pointerId)
      viewportRef.current?.setAttribute("data-deck-phase", "dragging")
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
  }, [applyVars, detachBlurGuard, hasNext, hasPrev, latestRef, resetDeckImmediate])

  const finishGesture = useCallback((event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    gestureRef.current = null
    detachBlurGuard()
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    if (gesture.axis !== "horizontal") return
    if (cancelled) {
      animateToStep("cancel", true)
      return
    }
    const dx = event.clientX - gesture.startX
    const committed = isHorizontalSwipeCommitted({
      dx,
      elapsedMs: (event.timeStamp || Date.now()) - gesture.startTime,
      width: viewportRef.current?.clientWidth || FALLBACK_DECK_WIDTH_PX,
    })
    if (committed && dx < 0 && hasNext) animateToStep("next", true)
    else if (committed && dx > 0 && hasPrev) animateToStep("prev", true)
    else animateToStep("cancel", true)
  }, [animateToStep, detachBlurGuard, hasNext, hasPrev])

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }, [])

  const onDeckKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isInteractiveSwipeExclusion(event.target)) return
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (event.key === "ArrowRight") {
      const current = flushPendingSettle()
      if (current < CARDS.length - 1) { event.preventDefault(); animateToStep("next", false, current) }
    } else if (event.key === "ArrowLeft") {
      const current = flushPendingSettle()
      if (current > 0) { event.preventDefault(); animateToStep("prev", false, current) }
    }
  }, [animateToStep, flushPendingSettle])

  const activatePeek = useCallback((targetIndex: number) => {
    viewportRef.current?.removeAttribute("data-deck-hover")
    const current = flushPendingSettle()
    if (targetIndex === current) return
    animateToStep(targetIndex > current ? "next" : "prev", false, current)
  }, [animateToStep, flushPendingSettle])

  const handleHoverPeek = useCallback((hover: "next" | "prev" | null) => {
    if (hover) viewportRef.current?.setAttribute("data-deck-hover", hover)
    else viewportRef.current?.removeAttribute("data-deck-hover")
  }, [])

  const liveSlot: -1 | 0 | 1 = activeIndex === 0 ? 0 : -1
  const tasksSlot: -1 | 0 | 1 = activeIndex === 1 ? 0 : 1

  return (
    <div
      data-slot="combo-card-deck"
      data-testid="combo-card-deck"
      data-front-card={frontCard}
      data-base-ui-swipe-ignore="x"
      className={styles.comboDeckStage}
      onKeyDown={onDeckKeyDown}
    >
      <div
        ref={bindViewportRef}
        data-slot="combo-card-deck-viewport"
        data-deck-phase="idle"
        data-deck-entering={entering ? "true" : undefined}
        className={styles.comboDeckViewport}
        onAnimationEnd={() => { if (entering) setEntering(false) }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishGesture(e, false)}
        onPointerCancel={(e) => finishGesture(e, true)}
        onLostPointerCapture={(e) => { if (e.target === e.currentTarget) finishGesture(e, true) }}
        onClickCapture={onClickCapture}
      >
        <DeckCardSlot card="live" slot={liveSlot} label="Show Live card" onFocusBack={() => activatePeek(0)} onHoverPeek={handleHoverPeek}>
          {renderLive(liveSlot === 0 ? "front" : "back")}
        </DeckCardSlot>
        <DeckCardSlot card="tasks" slot={tasksSlot} label="Show Tasks card" onFocusBack={() => activatePeek(1)} onHoverPeek={handleHoverPeek}>
          {renderTasks(tasksSlot === 0 ? "front" : "back")}
        </DeckCardSlot>
      </div>
    </div>
  )
}
