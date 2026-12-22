"use client"

import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { cn } from "@/lib/utils"
import styles from "./combo-deck.module.css"

export type ActiveSessionsComboCard = "live" | "tasks"

const SWIPE_AXIS_LOCK_PX = 8
const SWIPE_AXIS_RATIO = 1.25
const SWIPE_COMMIT_PX = 48
const SWIPE_FLICK_PX = 22
const SWIPE_FLICK_VELOCITY = 0.28

function DeckCardSlot({ card, role, swapTick, label, onFocusBack, children }: {
  card: ActiveSessionsComboCard
  role: "front" | "back"
  swapTick: "a" | "b" | undefined
  label: string
  onFocusBack: () => void
  children: ReactNode
}) {
  const isBack = role === "back"
  return (
    <div data-slot="combo-deck-slot" data-deck-card={card} data-deck-role={role} data-swap-tick={swapTick} className={styles.comboDeckSlot}>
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
  const [frontCard, setFrontCard] = useState<ActiveSessionsComboCard>(initialCard)
  const [swapCount, setSwapCount] = useState(0)
  const [entering, setEntering] = useState(true)
  const viewportRef = useRef<HTMLDivElement>(null)
  const settleTimerRef = useRef<number | null>(null)
  const gestureRef = useRef<{ pointerId: number; startX: number; startY: number; startTime: number; axis: "pending" | "horizontal" | "vertical" } | null>(null)

  const swapCards = useCallback((target?: ActiveSessionsComboCard) => {
    setEntering(false)
    setFrontCard((prev) => {
      const next = target ?? (prev === "live" ? "tasks" : "live")
      if (next !== prev) setSwapCount((c) => c + 1)
      return next
    })
  }, [])

  const bindViewportRef = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node
    if (!node && settleTimerRef.current !== null) { window.clearTimeout(settleTimerRef.current); settleTimerRef.current = null }
  }, [])

  const applyDragVars = useCallback((dx: number, progress: number) => {
    viewportRef.current?.style.setProperty("--combo-drag-x", `${dx}px`)
    viewportRef.current?.style.setProperty("--combo-drag-p", `${progress}`)
  }, [])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || (event.pointerType !== "touch" && event.pointerType !== "pen")) return
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable='true']")) return
    setEntering(false)
    if (settleTimerRef.current !== null) { window.clearTimeout(settleTimerRef.current); settleTimerRef.current = null }
    gestureRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, startTime: event.timeStamp || Date.now(), axis: "pending" }
  }, [])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current
    if (!g || g.pointerId !== event.pointerId) return
    const dx = event.clientX - g.startX
    const dy = event.clientY - g.startY
    if (g.axis === "pending") {
      if (Math.hypot(dx, dy) < SWIPE_AXIS_LOCK_PX) return
      if (Math.abs(dx) > Math.abs(dy) * SWIPE_AXIS_RATIO) {
        g.axis = "horizontal"
        event.currentTarget.setPointerCapture?.(event.pointerId)
        viewportRef.current?.setAttribute("data-deck-phase", "dragging")
      } else { g.axis = "vertical"; gestureRef.current = null; return }
    }
    if (g.axis !== "horizontal") return
    const limit = (viewportRef.current?.clientWidth || 340) * 0.45
    const clamped = Math.max(-limit, Math.min(limit, dx))
    applyDragVars(clamped, Math.min(1, Math.abs(clamped) / limit))
  }, [applyDragVars])

  const finishGesture = useCallback((event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const g = gestureRef.current
    if (!g || g.pointerId !== event.pointerId) return
    gestureRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture?.(event.pointerId)
    if (g.axis !== "horizontal") return
    const dx = event.clientX - g.startX
    const velocity = Math.abs(dx) / Math.max(1, (event.timeStamp || Date.now()) - g.startTime)
    const committed = !cancelled && (Math.abs(dx) >= SWIPE_COMMIT_PX || (Math.abs(dx) >= SWIPE_FLICK_PX && velocity >= SWIPE_FLICK_VELOCITY))
    applyDragVars(0, 0)
    if (committed) { viewportRef.current?.setAttribute("data-deck-phase", "idle"); swapCards() }
    else if (viewportRef.current) {
      viewportRef.current.setAttribute("data-deck-phase", "settling")
      settleTimerRef.current = window.setTimeout(() => { settleTimerRef.current = null; viewportRef.current?.setAttribute("data-deck-phase", "idle") }, 250)
    }
  }, [applyDragVars, swapCards])

  const onDeckKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable='true']")) return
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); swapCards() }
  }, [swapCards])

  const swapTick = swapCount === 0 ? undefined : swapCount % 2 === 1 ? "a" : "b"
  const liveRole = frontCard === "live" ? "front" : "back"
  const tasksRole = frontCard === "tasks" ? "front" : "back"

  return (
    <div data-slot="combo-card-deck" data-testid="combo-card-deck" data-front-card={frontCard} data-base-ui-swipe-ignore="x" className={styles.comboDeckStage} onKeyDown={onDeckKeyDown}>
      <div
        ref={bindViewportRef} data-slot="combo-card-deck-viewport" data-deck-phase="idle" data-deck-entering={entering ? "true" : undefined}
        className={styles.comboDeckViewport} onAnimationEnd={() => { if (entering) setEntering(false) }}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={(e) => finishGesture(e, false)} onPointerCancel={(e) => finishGesture(e, true)}
      >
        <DeckCardSlot card="live" role={liveRole} swapTick={swapTick} label="Show Live card" onFocusBack={() => swapCards("live")}>
          {renderLive(liveRole)}
        </DeckCardSlot>
        <DeckCardSlot card="tasks" role={tasksRole} swapTick={swapTick} label="Show Tasks card" onFocusBack={() => swapCards("tasks")}>
          {renderTasks(tasksRole)}
        </DeckCardSlot>
      </div>
    </div>
  )
}
