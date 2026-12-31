"use client"

import { community_schedule_attention_needed_aria } from "#paraglide/messages/community_schedule_attention_needed_aria"
import { community_schedule_days_of_week_aria } from "#paraglide/messages/community_schedule_days_of_week_aria"
import { community_schedule_empty_day } from "#paraglide/messages/community_schedule_empty_day"
import { community_schedule_overflow_aria } from "#paraglide/messages/community_schedule_overflow_aria"
import {
  community_schedule_overlapping_tasks_count,
} from "#paraglide/messages/community_schedule_overlapping_tasks_count"
import {
  useCallback, useId, useMemo, useRef, useState,
  type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode, type TransitionEvent,
} from "react"
import { prefersReducedMotion } from "@/lib/reduced-motion"
import { CalendarDays, Check, RefreshCw, TriangleAlertIcon } from "@/components/icons/lucide"
import { useScheduleSettleTimer } from "@/hooks/community/use-schedule-settle-timer"
import { EmptyState } from "@/components/community/empty-state"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useInitialWeekScroll, useScheduleClockMinute } from "@/hooks/community/use-schedule"
import { isOccurrenceDegraded } from "@/lib/community/bots/schedule"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { ScheduleActorAvatar } from "./schedule-actor"
import { ScheduleLedgerEventBody } from "./schedule-agenda-view"
import {
  addLocalDays, CASCADE_STEP_PX, formatHourLabel, formatLocalTimeZoneFull, formatLocalTimeZoneShort,
  formatMobileDayHeading, formatOccurrenceStartTime, formatOccurrenceTime, formatWeekdayShort,
  isSameLocalDay, layoutDayOccurrences, localDayKey, MAX_CASCADE_DEPTH, resolveOccurrenceAck,
  WEEK_HOUR_HEIGHT_PX, WEEK_HOURS, type PositionedDayBlock, type PositionedOverflowGroup,
} from "./schedule-date"
import {
  advanceScheduleDaySwipe,
  beginScheduleDaySwipe,
  finishScheduleDaySwipe,
  type ScheduleDaySwipeGesture,
  type ScheduleDaySwipeStep,
} from "./schedule-mobile-swipe"
import { ScheduleAgendaInlineSkeleton, ScheduleWeekInlineSkeleton } from "./schedule-skeleton"
import { ScheduleBotDot, ScheduleRunStatusBadge } from "./schedule-status"
import type { ScheduleOccurrenceItem } from "./schedule-types"
import styles from "./schedule.module.css"

const TOTAL_GRID_HEIGHT_PX = WEEK_HOURS.length * WEEK_HOUR_HEIGHT_PX
const SWIPE_SETTLE_FALLBACK_MS = 240
const WEEK_BLOCK_EDGE_PX = 2
const WEEK_BLOCK_GAP_PX = 2
const OVERFLOW_RAIL_WIDTH_PX = 36
const WEEK_CREATOR_CLASS = "mt-auto flex min-w-0 shrink-0 items-center gap-1 leading-snug text-muted-foreground"

function computeBlockHorizontalStyle(block: PositionedDayBlock): { left: string; width: string } {
  const indentPx = Math.min(block.cascadeDepth, MAX_CASCADE_DEPTH) * CASCADE_STEP_PX
  const baseLeftPx = indentPx + WEEK_BLOCK_EDGE_PX
  const rightReservePx = block.hasOverflowRail
    ? OVERFLOW_RAIL_WIDTH_PX + WEEK_BLOCK_GAP_PX + WEEK_BLOCK_EDGE_PX
    : WEEK_BLOCK_EDGE_PX

  if (block.columnCount <= 1) {
    return {
      left: `${baseLeftPx}px`,
      width: `calc(100% - ${baseLeftPx + rightReservePx}px)`,
    }
  }

  const totalOverheadPx = baseLeftPx + rightReservePx + WEEK_BLOCK_GAP_PX * (block.columnCount - 1)
  const widthExpr = `(100% - ${totalOverheadPx}px) / ${block.columnCount}`
  return {
    left: block.column === 0
      ? `${baseLeftPx}px`
      : `calc(${baseLeftPx}px + (${widthExpr} + ${WEEK_BLOCK_GAP_PX}px) * ${block.column})`,
    width: `calc(${widthExpr})`,
  }
}

function ScheduleOverflowRail({
  overflow,
  selectedOccurrenceKey,
  onSelectOccurrence,
}: {
  overflow: PositionedOverflowGroup
  selectedOccurrenceKey: string | null
  onSelectOccurrence: (occurrence: ScheduleOccurrenceItem) => void
}) {
  const [open, setOpen] = useState(false)
  const firstItem = overflow.items[0]
  const slotTime = firstItem ? formatOccurrenceStartTime(firstItem) : ""
  const hiddenItems = overflow.items.slice(1)
  const blockHeight = Math.max(28, overflow.heightPx - 2)
  const showDots = blockHeight >= 46
  const hasSelectedHidden = hiddenItems.some((item) => item.occurrenceKey === selectedOccurrenceKey)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-open={open || undefined}
            data-schedule-overflow-trigger=""
            aria-label={community_schedule_overflow_aria({
              count: String(overflow.hiddenCount),
              time: slotTime,
            })}
            style={{
              top: overflow.topPx + 1,
              height: blockHeight,
              right: `${WEEK_BLOCK_EDGE_PX}px`,
              width: `${OVERFLOW_RAIL_WIDTH_PX}px`,
              "--schedule-block-z": overflow.zIndex,
            } as CSSProperties}
            className={cn(
              styles.overflowRail,
              "pointer-events-auto absolute flex cursor-pointer flex-col items-center justify-center gap-1",
              "overflow-hidden rounded-md border px-1 text-center focus-visible:outline-none",
              hasSelectedHidden && styles.overflowRailSelected,
            )}
          />
        }
      >
        <span className={cn(styles.compactText, "font-mono leading-none font-semibold tabular-nums text-foreground")}>
          +{overflow.hiddenCount}
        </span>
        {showDots ? (
          <span aria-hidden className="flex items-center justify-center gap-0.5">
            {hiddenItems.slice(0, 3).map((item) => (
              <ScheduleBotDot key={item.occurrenceKey} actorId={item.event.creator.id} size="sm" className="size-1.5" />
            ))}
          </span>
        ) : null}
      </PopoverTrigger>

      <PopoverContent align="start" side="right" sideOffset={6} className="w-72 overflow-hidden p-0">
        <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-1.5">
          <span className="font-mono text-xs font-semibold tabular-nums text-foreground">
            {slotTime}
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">
            {community_schedule_overlapping_tasks_count({ count: overflow.items.length })}
          </span>
        </div>
        <ScrollArea className="max-h-72" contentClassName="flex flex-col gap-1 p-1.5">
          {overflow.items.map((item) => {
            const { event } = item
            const runStatus = item.runStatus ?? event.lastExecution?.status ?? null
            const degraded = isOccurrenceDegraded(item)
            const ack = resolveOccurrenceAck(item)
            const isSelected = selectedOccurrenceKey === item.occurrenceKey
            return (
              <button
                key={item.occurrenceKey}
                type="button"
                data-schedule-overflow-item={event.id}
                onClick={() => {
                  setOpen(false)
                  onSelectOccurrence(item)
                }}
                className={cn(
                  "flex w-full cursor-pointer flex-col gap-1 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/55 focus-visible:bg-muted/65 focus-visible:outline-none",
                  degraded && "bg-warning/6 hover:bg-warning/12",
                  isSelected && "bg-muted/70",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <ScheduleBotDot actorId={event.creator.id} size="sm" />
                    <span className="min-w-0 truncate text-xs leading-snug font-medium text-foreground">
                      {event.title}
                    </span>
                  </div>
                  <ScheduleRunStatusBadge status={runStatus} className="shrink-0" />
                </div>
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className={cn(styles.microText, "font-mono tabular-nums")}>{formatOccurrenceTime(item)}</span>
                  <span className="flex min-w-0 items-center gap-1">
                    <ScheduleActorAvatar actor={event.creator} size={14} />
                    <span className="truncate">{event.creator.name}</span>
                  </span>
                </div>
                {ack.ackResult ? (
                  <p className="truncate text-xs text-muted-foreground/90">
                    {ack.ackResult}
                  </p>
                ) : null}
              </button>
            )
          })}
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

type MobileSwipeState =
  | { phase: "idle" }
  | { phase: "dragging"; offsetX: number; containerWidth: number }
  | { phase: "settling"; targetStep: ScheduleDaySwipeStep }

function hasActiveSelection(): boolean {
  if (typeof window === "undefined") return false
  const selection = window.getSelection?.()
  return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0)
}

function MobileDayPane({
  day,
  now,
  items,
  refreshing,
  selectedOccurrenceKey,
  onSelectOccurrence,
  interactive,
  slideClassName,
}: {
  day: Date
  now: Date
  items: readonly ScheduleOccurrenceItem[]
  refreshing: boolean
  selectedOccurrenceKey: string | null
  onSelectOccurrence: (occurrence: ScheduleOccurrenceItem) => void
  interactive: boolean
  slideClassName?: string
}) {
  const heading = useMemo(() => formatMobileDayHeading(day, now), [day, now])
  const countLabel = refreshing
    ? "Updating…"
    : items.length === 0
      ? "No tasks"
      : items.length === 1
        ? "1 task"
        : `${items.length} tasks`

  const body = refreshing ? (
    <ScheduleAgendaInlineSkeleton />
  ) : items.length === 0 ? (
    <div className="flex flex-1 items-center justify-center px-6 py-16">
      <EmptyState icon={CalendarDays} label={community_schedule_empty_day()} />
    </div>
  ) : (
    <div className="flex flex-col gap-5 px-2 pt-2 pb-6">
      {items.map((occurrence) => {
        const { event } = occurrence
        const degraded = isOccurrenceDegraded(occurrence)
        return (
          <div
            key={occurrence.occurrenceKey}
            role={interactive ? "button" : undefined}
            tabIndex={interactive ? 0 : undefined}
            data-testid={interactive ? tid.scheduleEvent(event.id) : undefined}
            onClick={interactive ? () => onSelectOccurrence(occurrence) : undefined}
            onKeyDown={interactive ? (keyEvent) => {
              if (keyEvent.target === keyEvent.currentTarget && (keyEvent.key === "Enter" || keyEvent.key === " ")) {
                keyEvent.preventDefault()
                onSelectOccurrence(occurrence)
              }
            } : undefined}
            className={cn(
              styles.ledgerRow,
              "flex min-h-11 w-full cursor-pointer flex-col gap-2.5 rounded-xl px-3 py-3 text-left hover:bg-muted/45",
              "active:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              "focus-visible:ring-inset",
              degraded && "bg-warning/6 hover:bg-warning/10",
              interactive && selectedOccurrenceKey === occurrence.occurrenceKey && "bg-muted/60",
            )}
          >
            <ScheduleLedgerEventBody occurrence={occurrence} compactBadges />
          </div>
        )
      })}
    </div>
  )

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col bg-background", slideClassName)}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/45 px-4 py-2.5">
        <h2 className="text-xs font-semibold text-foreground">{heading}</h2>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">{countLabel}</span>
      </div>
      {interactive ? (
        <ScrollArea className="min-h-0 flex-1" contentClassName="flex min-h-full flex-col">
          {body}
        </ScrollArea>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {body}
        </div>
      )}
    </div>
  )
}

export function ScheduleWeekView({
  weekKey,
  direction = 0,
  refreshing = false,
  weekDays,
  selectedDay,
  onSelectDay,
  occurrences,
  selectedOccurrenceKey,
  onSelectOccurrence,
  emptyState,
}: {
  weekKey?: string
  direction?: -1 | 0 | 1
  refreshing?: boolean
  weekDays: readonly Date[]
  selectedDay: Date
  onSelectDay: (day: Date) => void
  occurrences: readonly ScheduleOccurrenceItem[]
  selectedOccurrenceKey: string | null
  onSelectOccurrence: (occurrence: ScheduleOccurrenceItem) => void
  emptyState?: ReactNode
}) {
  const now = useScheduleClockMinute()
  const scrollViewportRef = useRef<HTMLDivElement>(null)
  const initialHour = Math.max(0, Math.min(18, now.getHours() - 1, 8))
  useInitialWeekScroll(scrollViewportRef, WEEK_HOUR_HEIGHT_PX, initialHour)

  const [swipeState, setSwipeState] = useState<MobileSwipeState>({ phase: "idle" })
  const [swipedToDayKey, setSwipedToDayKey] = useState<string | null>(null)
  const gestureRef = useRef<{ pointerId: number; gesture: ScheduleDaySwipeGesture } | null>(null)
  const suppressClickRef = useRef(false)
  const settledRef = useRef(false)
  const { schedule: scheduleSettleTimer, clear: clearSettleTimer } = useScheduleSettleTimer()

  const byDayKey = useMemo(() => {
    const map = new Map<string, ScheduleOccurrenceItem[]>()
    for (const day of weekDays) map.set(localDayKey(day), [])
    for (const item of occurrences) {
      const d = new Date(item.startAt)
      if (Number.isNaN(d.getTime())) continue
      const key = localDayKey(d)
      const bucket = map.get(key)
      if (bucket) bucket.push(item)
    }
    for (const list of map.values()) {
      list.sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime())
    }
    return map
  }, [occurrences, weekDays])

  const resolvedWeekKey = weekKey ?? (weekDays[0] ? localDayKey(weekDays[0]) : localDayKey(selectedDay))
  const selectedDayKey = localDayKey(selectedDay)
  const selectedDayIndex = weekDays.findIndex((day) => localDayKey(day) === selectedDayKey)
  const isSelectedToday = selectedDayIndex >= 0 && isSameLocalDay(weekDays[selectedDayIndex]!, now)
  const mobileDayItems = byDayKey.get(selectedDayKey) ?? []
  const prevDay = useMemo(() => addLocalDays(selectedDay, -1), [selectedDay])
  const nextDay = useMemo(() => addLocalDays(selectedDay, 1), [selectedDay])
  const prevDayKey = localDayKey(prevDay)
  const nextDayKey = localDayKey(nextDay)
  const prevDayInWeek = byDayKey.has(prevDayKey)
  const nextDayInWeek = byDayKey.has(nextDayKey)
  const prevDayItems = byDayKey.get(prevDayKey) ?? []
  const nextDayItems = byDayKey.get(nextDayKey) ?? []

  const nowMinutes = now.getHours() * 60 + now.getMinutes()
  const nowTopPx = (nowMinutes / 60) * WEEK_HOUR_HEIGHT_PX
  const tzShort = useMemo(() => formatLocalTimeZoneShort(now), [now])
  const tzFull = useMemo(() => formatLocalTimeZoneFull(), [])

  const finishSettle = useCallback(
    (targetStep: ScheduleDaySwipeStep) => {
      if (settledRef.current) return
      settledRef.current = true
      clearSettleTimer()
      if (targetStep !== 0) {
        const nextTarget = addLocalDays(selectedDay, targetStep)
        setSwipedToDayKey(localDayKey(nextTarget))
        onSelectDay(nextTarget)
      }
      setSwipeState({ phase: "idle" })
    },
    [clearSettleTimer, onSelectDay, selectedDay],
  )

  const handleStripSelectDay = useCallback(
    (day: Date) => {
      clearSettleTimer()
      gestureRef.current = null
      settledRef.current = true
      setSwipedToDayKey(null)
      setSwipeState({ phase: "idle" })
      onSelectDay(day)
    },
    [clearSettleTimer, onSelectDay],
  )

  const handleSwipePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    suppressClickRef.current = false
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return
    if (!event.isPrimary || swipeState.phase === "settling") return
    if (hasActiveSelection()) return

    const rect = event.currentTarget.getBoundingClientRect()
    const viewportWidth = typeof window !== "undefined" ? window.innerWidth : rect.width
    const gesture = beginScheduleDaySwipe(
      event.clientX,
      event.clientY,
      rect.width || viewportWidth || 390,
      viewportWidth,
      event.timeStamp,
    )
    if (!gesture) return
    gestureRef.current = { pointerId: event.pointerId, gesture }
  }

  const handleSwipePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = gestureRef.current
    if (!active || active.pointerId !== event.pointerId) return
    if (hasActiveSelection()) {
      gestureRef.current = null
      setSwipeState({ phase: "idle" })
      return
    }
    const nextGesture = advanceScheduleDaySwipe(active.gesture, event.clientX, event.clientY)
    gestureRef.current = { pointerId: active.pointerId, gesture: nextGesture }
    if (nextGesture.intent === "horizontal") {
      if (active.gesture.intent !== "horizontal") {
        suppressClickRef.current = true
        event.currentTarget.setPointerCapture?.(event.pointerId)
      }
      setSwipeState({
        phase: "dragging",
        offsetX: nextGesture.offsetX,
        containerWidth: nextGesture.containerWidth,
      })
    }
  }

  const handleSwipePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const active = gestureRef.current
    if (!active || active.pointerId !== event.pointerId) return
    gestureRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }

    if (active.gesture.intent !== "horizontal") {
      if (swipeState.phase !== "idle") setSwipeState({ phase: "idle" })
      return
    }

    const targetStep = finishScheduleDaySwipe(active.gesture, event.clientX, event.timeStamp)
    if (prefersReducedMotion()) {
      if (targetStep !== 0) {
        const nextTarget = addLocalDays(selectedDay, targetStep)
        setSwipedToDayKey(localDayKey(nextTarget))
        onSelectDay(nextTarget)
      }
      setSwipeState({ phase: "idle" })
      return
    }

    settledRef.current = false
    setSwipeState({ phase: "settling", targetStep })
    scheduleSettleTimer(() => {
      finishSettle(targetStep)
    }, SWIPE_SETTLE_FALLBACK_MS)
  }

  const handleSwipePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    const active = gestureRef.current
    if (!active || active.pointerId !== event.pointerId) return
    gestureRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    if (swipeState.phase === "dragging") {
      settledRef.current = false
      setSwipeState({ phase: "settling", targetStep: 0 })
      scheduleSettleTimer(() => finishSettle(0), SWIPE_SETTLE_FALLBACK_MS)
    }
  }

  const handleSwipeLostPointerCapture = (event: PointerEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) handleSwipePointerCancel(event)
  }

  const handleSwipeClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  const handleTrackTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.propertyName !== "transform") return
    if (swipeState.phase !== "settling") return
    finishSettle(swipeState.targetStep)
  }

  const showAdjacentPanes = swipeState.phase !== "idle"
  const trackTransform = swipeState.phase === "dragging"
    ? `translate3d(${swipeState.offsetX}px, 0, 0)`
    : swipeState.phase === "settling"
      ? swipeState.targetStep === 1
        ? "translate3d(-100%, 0, 0)"
        : swipeState.targetStep === -1
          ? "translate3d(100%, 0, 0)"
          : "translate3d(0px, 0, 0)"
      : undefined

  const clampedPillIndex = selectedDayIndex < 0
    ? 0
    : swipeState.phase === "dragging"
      ? Math.max(0, Math.min(6, selectedDayIndex - swipeState.offsetX / swipeState.containerWidth))
      : swipeState.phase === "settling"
        ? Math.max(0, Math.min(6, selectedDayIndex + swipeState.targetStep))
        : selectedDayIndex

  const mobileTapSlideClass = swipedToDayKey !== selectedDayKey && swipeState.phase === "idle" && direction !== 0
    ? direction > 0
      ? styles.slideFromRight
      : styles.slideFromLeft
    : undefined

  const weekSlideClass = direction > 0
    ? styles.slideFromRight
    : direction < 0
      ? styles.slideFromLeft
      : undefined

  const dayTabIdPrefix = useId()
  const dayPanelId = `${dayTabIdPrefix}-day-panel`
  const selectedDayTabId = selectedDayIndex >= 0 ? `${dayTabIdPrefix}-day-tab-${selectedDayIndex}` : undefined
  const showEmptyWeekState = !refreshing && occurrences.length === 0 && Boolean(emptyState)

  return (
    <div data-testid={tid.scheduleWeekGrid} className="flex min-h-0 flex-1 flex-col">
      <div className={cn("flex flex-col sm:hidden", !showEmptyWeekState && "min-h-0 flex-1")}>
        <div className="shrink-0 overflow-hidden border-b border-border/50 bg-background px-4 py-3">
          <div className={styles.dayStrip}>
            <div
              role="tablist"
              aria-label={community_schedule_days_of_week_aria()}
              className={styles.dayStripTrack}
            >
              {selectedDayIndex >= 0 ? (
                <span
                  key={resolvedWeekKey}
                  aria-hidden
                  style={{
                    transform: `translate3d(calc(${clampedPillIndex} * (100% + 4px)), 0, 0)`,
                  }}
                  className={cn(
                    styles.dayStripPill,
                    isSelectedToday && styles.dayStripPillToday,
                    swipeState.phase === "dragging" && styles.dayStripPillDragging,
                  )}
                />
              ) : null}
              {weekDays.map((day, slotIndex) => {
                const key = localDayKey(day)
                const isSelected = key === selectedDayKey
                const isToday = isSameLocalDay(day, now)
                const dayItems = byDayKey.get(key) ?? []
                return (
                  <button
                    key={slotIndex}
                    id={`${dayTabIdPrefix}-day-tab-${slotIndex}`}
                    type="button"
                    role="tab"
                    aria-controls={dayPanelId}
                    aria-selected={isSelected}
                    data-selected={isSelected || undefined}
                    data-today={isToday || undefined}
                    onClick={() => handleStripSelectDay(day)}
                    className={cn(
                      styles.dayKey,
                      "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                      !isSelected && isToday && "text-primary",
                    )}
                  >
                    <span className={cn(styles.compactText, "relative z-10 font-medium opacity-80")}>
                      {formatWeekdayShort(day)}
                    </span>
                    <span className="relative z-10 font-mono text-sm leading-none font-semibold tabular-nums">
                      {day.getDate()}
                    </span>
                    <span aria-hidden className="relative z-10 flex h-1.5 items-center gap-0.5">
                      {!refreshing && dayItems.slice(0, 3).map((item) => (
                        <ScheduleBotDot
                          key={item.occurrenceKey}
                          actorId={item.event.creator.id}
                          size="sm"
                          className={cn(
                            "size-1",
                            isSelected && isToday && "ring-1 ring-primary-foreground/65",
                          )}
                        />
                      ))}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        {!showEmptyWeekState ? (
        <div
          data-swipe-ignore=""
          data-schedule-swipe-surface="true"
          onPointerDown={handleSwipePointerDown}
          onPointerMove={handleSwipePointerMove}
          onPointerUp={handleSwipePointerUp}
          onPointerCancel={handleSwipePointerCancel}
          onLostPointerCapture={handleSwipeLostPointerCapture}
          onClickCapture={handleSwipeClickCapture}
          className="relative flex min-h-0 flex-1 flex-col overflow-hidden touch-pan-y"
        >
          <div
            onTransitionEnd={handleTrackTransitionEnd}
            style={trackTransform ? { transform: trackTransform } : undefined}
            className={cn(
              "relative flex min-h-0 flex-1",
              swipeState.phase !== "idle" && "will-change-transform",
              swipeState.phase === "settling" && styles.daySwipeTrackSettling,
            )}
          >
            {showAdjacentPanes ? (
              <div aria-hidden className="pointer-events-none absolute inset-y-0 right-full flex w-full flex-col">
                <MobileDayPane
                  day={prevDay}
                  now={now}
                  items={prevDayItems}
                  refreshing={refreshing || !prevDayInWeek}
                  selectedOccurrenceKey={null}
                  onSelectOccurrence={onSelectOccurrence}
                  interactive={false}
                />
              </div>
            ) : null}

            <div id={dayPanelId} role="tabpanel" aria-labelledby={selectedDayTabId} className="flex min-h-0 w-full shrink-0 flex-col">
              <MobileDayPane
                key={selectedDayKey}
                day={selectedDay}
                now={now}
                items={mobileDayItems}
                refreshing={refreshing}
                selectedOccurrenceKey={selectedOccurrenceKey}
                onSelectOccurrence={onSelectOccurrence}
                interactive
                slideClassName={mobileTapSlideClass}
              />
            </div>

            {showAdjacentPanes ? (
              <div aria-hidden className="pointer-events-none absolute inset-y-0 left-full flex w-full flex-col">
                <MobileDayPane
                  day={nextDay}
                  now={now}
                  items={nextDayItems}
                  refreshing={refreshing || !nextDayInWeek}
                  selectedOccurrenceKey={null}
                  onSelectOccurrence={onSelectOccurrence}
                  interactive={false}
                />
              </div>
            ) : null}
          </div>
        </div>
        ) : null}
      </div>

      <div className={cn("hidden flex-col bg-background sm:flex", !showEmptyWeekState && "min-h-0 flex-1")}>
        <div className="grid shrink-0 grid-cols-[4rem_minmax(0,1fr)] overflow-hidden border-b border-border/65 bg-background">
          <div className="flex items-end justify-end border-r border-border/45 pr-2.5 pb-2 select-none">
            <span
              title={tzFull}
              className={cn(styles.microText, "font-mono leading-none font-medium tracking-wide text-muted-foreground")}
            >
              {tzShort}
            </span>
          </div>
          <div className="relative grid grid-cols-7">
            {selectedDayIndex >= 0 ? (
              <span
                key={resolvedWeekKey}
                aria-hidden
                style={{
                  transform: `translate3d(${selectedDayIndex * 100}%, 0, 0)`,
                }}
                className={cn(
                  styles.desktopDayPillSlot,
                  isSelectedToday && "opacity-0",
                )}
              >
                <span className="size-8 rounded-full bg-muted dark:bg-white/12" />
              </span>
            ) : null}
            {weekDays.map((day, slotIndex) => {
              const key = localDayKey(day)
              const isToday = isSameLocalDay(day, now)
              const dayItems = byDayKey.get(key) ?? []
              return (
                <button
                  key={slotIndex}
                  type="button"
                  onClick={() => handleStripSelectDay(day)}
                  className={cn(
                    "relative z-10 flex flex-col items-center justify-center gap-1 border-r border-border/35 px-1.5 py-2.5 text-center transition-colors duration-150 last:border-r-0 hover:bg-muted/35 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset motion-reduce:transition-none",
                    isToday && "bg-primary/4 dark:bg-primary/7",
                  )}
                >
                  <span
                    className={cn(
                      "text-xs leading-4 font-medium",
                      isToday ? "text-primary" : "text-muted-foreground",
                    )}
                  >
                    {formatWeekdayShort(day)}
                  </span>
                  <span
                    key={resolvedWeekKey}
                    className={cn(
                      weekSlideClass,
                      "grid size-8 place-items-center rounded-full font-mono text-base font-semibold tabular-nums",
                      isToday ? styles.todayDisc : "text-foreground",
                    )}
                  >
                    {day.getDate()}
                  </span>
                  <span aria-hidden className="flex h-1.5 items-center gap-1">
                    {!refreshing && dayItems.slice(0, 3).map((item) => (
                      <ScheduleBotDot
                        key={item.occurrenceKey}
                        actorId={item.event.creator.id}
                        size="sm"
                        className="size-1.25"
                      />
                    ))}
                  </span>
                </button>
              )
            })}
          </div>
        </div>

        {!showEmptyWeekState ? (
        <ScrollArea
          viewportRef={scrollViewportRef}
          className="min-h-0 flex-1"
          viewportClassName="size-full"
        >
          <div
            className="relative grid grid-cols-[4rem_minmax(0,1fr)] overflow-x-hidden"
            style={{ height: TOTAL_GRID_HEIGHT_PX }}
          >
            <div className="relative border-r border-border/45 bg-background select-none">
              {WEEK_HOURS.map((hour) => (
                <div
                  key={hour}
                  className={cn(styles.microText, "relative pr-2.5 text-right font-mono tabular-nums text-muted-foreground")}
                  style={{ height: WEEK_HOUR_HEIGHT_PX }}
                >
                  {hour > 0 ? (
                    <span className="relative -top-1.5 inline-block leading-none">{formatHourLabel(hour)}</span>
                  ) : null}
                </div>
              ))}
            </div>

            <div className="relative grid grid-cols-7">
              {weekDays.map((day, slotIndex) => {
                const isToday = isSameLocalDay(day, now)
                return (
                  <div
                    key={slotIndex}
                    className={cn(
                      "relative border-r border-border/35 last:border-r-0",
                      isToday && "bg-primary/3 dark:bg-primary/6",
                    )}
                  >
                    {WEEK_HOURS.map((hour) => (
                      <div
                        key={hour}
                        className={cn(styles.hourCell, "border-b border-border/40 last:border-b-0")}
                        style={{ height: WEEK_HOUR_HEIGHT_PX }}
                      />
                    ))}

                    {isToday ? (
                      <>
                        <div
                          aria-hidden
                          className="pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-primary/80"
                          style={{ top: nowTopPx }}
                        />
                        <span
                          aria-hidden
                          className="pointer-events-none absolute -left-1 z-30 size-2 -translate-y-1/2 rounded-full bg-primary ring-2 ring-background"
                          style={{ top: nowTopPx }}
                        />
                      </>
                    ) : null}
                  </div>
                )
              })}

              <div
                key={resolvedWeekKey}
                className={cn(
                  "pointer-events-none absolute inset-0 z-20 grid grid-cols-7",
                  weekSlideClass,
                )}
              >
                {weekDays.map((day, slotIndex) => {
                  const key = localDayKey(day)
                  const layout = refreshing
                    ? { blocks: [], overflows: [] }
                    : layoutDayOccurrences(byDayKey.get(key) ?? [], day, WEEK_HOUR_HEIGHT_PX)

                  return (
                    <div key={slotIndex} className="relative">
                      {layout.blocks.map((block) => {
                        const { item } = block
                        const { event } = item
                        const runStatus = item.runStatus ?? event.lastExecution?.status ?? null
                        const degraded = isOccurrenceDegraded(item)
                        const pendingAttention = degraded || runStatus === "pending"
                        const settled = runStatus === "completed"
                        const ack = resolveOccurrenceAck(item)
                        const isSelected = selectedOccurrenceKey === item.occurrenceKey
                        const isNarrow = block.columnCount >= 2 || block.hasOverflowRail
                        const isLayered = block.cascadeDepth > 0 || block.columnCount > 1 || block.hasOverflowRail
                        const singleLine = block.heightPx < 44
                        const showCreator = block.heightPx >= 56
                        const showAckPreview = Boolean(ack.ackResult) && block.heightPx >= 84
                        const multiLineAck = block.heightPx >= 108
                        const timeLabel = formatOccurrenceTime(item)
                        const startTimeLabel = formatOccurrenceStartTime(item)
                        const inlineTimeLabel = isNarrow ? startTimeLabel : timeLabel
                        const horizontal = computeBlockHorizontalStyle(block)
                        const blockTitle = ack.ackResult
                          ? `${event.title} (${timeLabel}) — ${ack.ackResult}`
                          : `${event.title} (${timeLabel})`

                        return (
                          <button
                            key={item.occurrenceKey}
                            type="button"
                            title={blockTitle}
                            data-testid={tid.scheduleEvent(event.id)}
                            data-schedule-cascade-depth={block.cascadeDepth > 0 ? String(block.cascadeDepth) : undefined}
                            onClick={() => onSelectOccurrence(item)}
                            style={{
                              top: block.topPx + 1,
                              height: Math.max(28, block.heightPx - 2),
                              left: horizontal.left,
                              width: horizontal.width,
                              "--schedule-block-z": block.zIndex,
                            } as CSSProperties}
                            className={cn(
                              styles.eventBlock,
                              "pointer-events-auto group absolute flex cursor-pointer overflow-hidden rounded-md",
                              "border text-left focus-visible:outline-none",
                              singleLine
                                ? "flex-row items-center gap-1 px-1.5 py-0.5"
                                : isNarrow
                                  ? "flex-col gap-0.5 px-1.5 py-1"
                                  : "flex-col gap-0.5 px-2 py-1",
                              pendingAttention
                                ? styles.eventBlockAttention
                                : settled
                                  ? styles.eventBlockSettled
                                  : styles.eventBlockScheduled,
                              block.cascadeDepth > 0
                                ? styles.eventBlockCascaded
                                : isLayered
                                  ? styles.eventBlockLayered
                                  : undefined,
                              isSelected && styles.eventBlockSelected,
                            )}
                          >
                            {singleLine ? (
                              <>
                                <ScheduleBotDot actorId={event.creator.id} size="sm" />
                                <span className="min-w-0 flex-1 truncate text-xs leading-snug font-medium text-foreground">
                                  {event.title}
                                </span>
                                {!isNarrow ? (
                                  <span className={cn(styles.microText, "shrink-0 font-mono leading-none tabular-nums text-muted-foreground")}>
                                    {startTimeLabel}
                                  </span>
                                ) : null}
                                {degraded ? (
                                  <TriangleAlertIcon
                                    className="size-3 shrink-0 text-warning"
                                    aria-label={community_schedule_attention_needed_aria()}
                                  />
                                ) : settled ? (
                                  <Check className="size-3 shrink-0 text-approval-pass" aria-hidden />
                                ) : null}
                              </>
                            ) : (
                              <>
                                <div className="flex min-w-0 items-center gap-1">
                                  <ScheduleBotDot actorId={event.creator.id} size="sm" />
                                  <span
                                    className={cn(
                                      "min-w-0 flex-1 truncate leading-snug font-medium text-foreground",
                                      isNarrow ? styles.compactText : "text-xs",
                                    )}
                                  >
                                    {event.title}
                                  </span>
                                  {block.compactHeader && !isNarrow ? (
                                    <span className={cn(styles.microText, "shrink-0 font-mono leading-none tabular-nums text-muted-foreground")}>
                                      {startTimeLabel}
                                    </span>
                                  ) : null}
                                  {degraded ? (
                                    <TriangleAlertIcon
                                      className="size-3 shrink-0 text-warning"
                                      aria-label={community_schedule_attention_needed_aria()}
                                    />
                                  ) : settled ? (
                                    <Check className="size-3 shrink-0 text-approval-pass" aria-hidden />
                                  ) : event.recurrence.recurring && !isNarrow ? (
                                    <RefreshCw className="size-2.5 shrink-0 text-muted-foreground" aria-hidden />
                                  ) : null}
                                </div>
                                {!block.compactHeader ? (
                                  <div className={cn(styles.microText, "min-w-0 truncate whitespace-nowrap font-mono leading-snug tabular-nums text-muted-foreground")}>
                                    {inlineTimeLabel}
                                  </div>
                                ) : null}
                                {showAckPreview && ack.ackResult ? (
                                  <p
                                    data-schedule-ack-result="block"
                                    className={cn(
                                      styles.compactText,
                                      "min-h-0 leading-snug text-muted-foreground",
                                      block.compactHeader && "pt-4",
                                      multiLineAck ? "line-clamp-2" : "truncate",
                                    )}
                                  >
                                    {ack.ackResult}
                                  </p>
                                ) : null}
                                {showCreator ? (
                                  <div className={cn(styles.compactText, WEEK_CREATOR_CLASS)}>
                                    <ScheduleActorAvatar actor={event.creator} size={14} />
                                    <span className="min-w-0 truncate">{event.creator.name}</span>
                                  </div>
                                ) : null}
                              </>
                            )}
                          </button>
                        )
                      })}

                      {layout.overflows.map((overflow) => (
                        <ScheduleOverflowRail
                          key={overflow.key}
                          overflow={overflow}
                          selectedOccurrenceKey={selectedOccurrenceKey}
                          onSelectOccurrence={onSelectOccurrence}
                        />
                      ))}
                    </div>
                  )
                })}
              </div>

              {refreshing ? <ScheduleWeekInlineSkeleton /> : null}
            </div>
          </div>
        </ScrollArea>
        ) : null}
      </div>

      {showEmptyWeekState ? (
        <div
          id={dayPanelId}
          role="tabpanel"
          aria-labelledby={selectedDayTabId}
          className="flex min-h-0 flex-1 flex-col bg-background"
        >
          <ScrollArea
            className="min-h-0 flex-1"
            viewportClassName="size-full"
            contentClassName="flex min-h-full flex-col"
          >
            {emptyState}
          </ScrollArea>
        </div>
      ) : null}
    </div>
  )
}
