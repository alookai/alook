"use client"

import { useMemo, type ReactNode } from "react"
import { CalendarDays, Check } from "@/components/icons/lucide"
import { EmptyState } from "@/components/community/empty-state"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  isOccurrenceDegraded,
  isScheduleSourceDegraded,
  resolveScheduleSourceKind,
} from "@/lib/community/bots/schedule"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { ScheduleActorAvatar } from "./schedule-actor"
import {
  formatAgendaDayLabel,
  formatOccurrenceTime,
  groupOccurrencesByDay,
  resolveOccurrenceAck,
} from "./schedule-date"
import {
  ScheduleBotDot,
  SchedulePrivateChatPill,
  ScheduleRecurrenceBadge,
  ScheduleRunStatusBadge,
  ScheduleSourceRefPill,
  ScheduleSourceStatusBadge,
} from "./schedule-status"
import type { ScheduleOccurrenceItem } from "./schedule-types"

export type ScheduleAgendaMotionStyles = {
  slideFromRight?: string
  slideFromLeft?: string
  todayDisc?: string
  ledgerRow?: string
}

export function ScheduleLedgerEventBody({
  occurrence,
  compactBadges = false,
  constrainCopy = false,
}: {
  occurrence: ScheduleOccurrenceItem
  compactBadges?: boolean
  constrainCopy?: boolean
}) {
  const { event } = occurrence
  const runStatus = occurrence.runStatus ?? event.lastExecution?.status ?? null
  const ack = resolveOccurrenceAck(occurrence)
  const hasAckResult = Boolean(ack.ackResult)
  const sourceKind = resolveScheduleSourceKind(event.sourceMessage)
  const showSourceStatus = isScheduleSourceDegraded(event.sourceMessage)
  const showRunStatus = Boolean(
    runStatus
      && runStatus !== "scheduled"
      && !(hasAckResult && runStatus === "completed")
      && !(showSourceStatus && runStatus === "blocked_access"),
  )
  const showExecutionChunk = hasAckResult || showSourceStatus || showRunStatus

  return (
    <>
      <div data-slot="schedule-agenda-task" className="flex min-w-0 flex-col gap-1">
        <div
          data-slot="schedule-agenda-header"
          className="flex min-w-0 items-center justify-between gap-2"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span
              className={
                "flex shrink-0 items-center gap-2 font-mono text-xs" +
                " font-medium tabular-nums text-muted-foreground"
              }
            >
              <ScheduleBotDot actorId={event.creator.id} />
              <span>{formatOccurrenceTime(occurrence)}</span>
            </span>
            <ScheduleRecurrenceBadge recurrence={event.recurrence} compact={compactBadges} />
          </div>
          <span
            data-slot="schedule-agenda-actor"
            className="flex min-w-0 shrink items-center gap-1.5 text-xs text-muted-foreground"
          >
            <ScheduleActorAvatar actor={event.creator} size={18} />
            <span className="truncate font-medium text-foreground/85">
              {event.creator.name}
            </span>
          </span>
        </div>

        <div data-slot="schedule-agenda-title" className="text-sm leading-snug font-medium text-foreground">
          {event.title}
        </div>
        {event.description ? (
          <p
            data-slot="schedule-agenda-description"
            className={cn(
              "line-clamp-2 text-xs leading-relaxed text-muted-foreground",
              constrainCopy && "max-w-2xl",
            )}
          >
            {event.description}
          </p>
        ) : null}
        {event.sourceMessage.accessible || sourceKind === "private_active" ? (
          <div
            data-slot="schedule-agenda-source"
            className="flex min-w-0 flex-wrap items-center pt-0.5 text-xs text-muted-foreground"
          >
            {event.sourceMessage.accessible ? (
              <ScheduleSourceRefPill source={event.sourceMessage} />
            ) : (
              <SchedulePrivateChatPill />
            )}
          </div>
        ) : null}
      </div>

      {showExecutionChunk ? (
        <div data-slot="schedule-agenda-execution" className="flex min-w-0 flex-col gap-1.5">
          {hasAckResult ? (
            <div
              data-schedule-ack-result="preview"
              className={cn(
                "rounded-r-md border-l-2 border-approval-pass/60 bg-muted/35 px-2.5 py-1.5",
                "text-xs leading-relaxed text-foreground/85 dark:bg-white/5",
                constrainCopy && "max-w-2xl",
              )}
            >
              <p className="line-clamp-2 whitespace-pre-wrap wrap-break-word">
                <Check
                  className="mr-1.5 inline-block size-3.5 align-[-0.18em] text-approval-pass"
                  aria-hidden
                />
                {ack.ackResult}
              </p>
            </div>
          ) : null}

          {showSourceStatus || showRunStatus ? (
            <div
              data-slot="schedule-agenda-footer"
              className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
            >
              {showSourceStatus ? (
                <ScheduleSourceStatusBadge
                  source={event.sourceMessage}
                  compact={compactBadges}
                />
              ) : null}
              {showRunStatus ? <ScheduleRunStatusBadge status={runStatus} /> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

export function ScheduleAgendaView({
  rangeKey,
  direction = 0,
  refreshing = false,
  occurrences,
  selectedOccurrenceKey,
  onSelectOccurrence,
  loadingSkeleton,
  emptyState,
  emptyLabel,
  motionStyles,
}: {
  rangeKey?: string
  direction?: -1 | 0 | 1
  refreshing?: boolean
  occurrences: readonly ScheduleOccurrenceItem[]
  selectedOccurrenceKey: string | null
  onSelectOccurrence: (occurrence: ScheduleOccurrenceItem) => void
  loadingSkeleton?: ReactNode
  emptyState?: ReactNode
  emptyLabel?: string
  motionStyles?: ScheduleAgendaMotionStyles
}) {
  const now = useMemo(() => new Date(), [])
  const groups = useMemo(() => groupOccurrencesByDay(occurrences), [occurrences])
  const rangeMotionClass = direction > 0
    ? motionStyles?.slideFromRight
    : direction < 0
      ? motionStyles?.slideFromLeft
      : undefined

  return (
    <ScrollArea className="min-h-0 flex-1 bg-background" contentClassName="flex min-h-full flex-col overflow-x-hidden">
      {refreshing ? (
        <div data-testid={tid.scheduleAgenda} className="flex flex-1 flex-col">
          {loadingSkeleton ?? null}
        </div>
      ) : groups.length === 0 ? (
        <div
          key={`empty:${rangeKey ?? "default"}`}
          data-testid={tid.scheduleAgenda}
          className={cn("flex flex-1 flex-col", rangeMotionClass)}
        >
          {emptyLabel ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 py-16">
              <EmptyState icon={CalendarDays} label={emptyLabel} />
            </div>
          ) : (
            emptyState ?? null
          )}
        </div>
      ) : (
        <div
          key={rangeKey ?? "agenda"}
          data-testid={tid.scheduleAgenda}
          className={cn("flex flex-col gap-8 pt-2 pb-6", rangeMotionClass)}
        >
          {groups.map((group) => {
            const heading = formatAgendaDayLabel(group.date, now)
            return (
              <section
                key={group.dayKey}
                aria-label={`${heading.primary} ${heading.secondary}`}
                className="grid min-w-0 gap-3 px-4 sm:grid-cols-[11rem_minmax(0,1fr)] sm:gap-6 sm:px-6"
              >
                <div className="flex items-center gap-3 sm:items-start sm:pt-2.5">
                  <div
                    className={cn(
                      "grid size-9 shrink-0 place-items-center rounded-full font-mono text-base font-semibold tabular-nums",
                      heading.isToday
                        ? (motionStyles?.todayDisc ?? "bg-primary text-primary-foreground shadow-xs")
                        : "bg-muted text-foreground",
                    )}
                  >
                    {group.date.getDate()}
                  </div>
                  <div className="flex min-w-0 flex-col">
                    <h2
                      className={cn(
                        "text-sm leading-snug font-semibold tabular-nums",
                        heading.isToday ? "text-primary" : "text-foreground",
                      )}
                    >
                      {heading.primary}
                    </h2>
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">
                      {heading.secondary}
                    </span>
                  </div>
                </div>

                <div className="flex min-w-0 flex-col gap-5">
                  {group.items.map((occurrence) => {
                    const { event } = occurrence
                    const degraded = isOccurrenceDegraded(occurrence)
                    return (
                      <div key={occurrence.occurrenceKey}>
                        <div
                          role="button"
                          tabIndex={0}
                          data-testid={tid.scheduleEvent(event.id)}
                          onClick={() => onSelectOccurrence(occurrence)}
                          onKeyDown={(keyEvent) => {
                            if (keyEvent.target === keyEvent.currentTarget && (keyEvent.key === "Enter" || keyEvent.key === " ")) {
                              keyEvent.preventDefault()
                              onSelectOccurrence(occurrence)
                            }
                          }}
                          className={cn(
                            motionStyles?.ledgerRow ?? "transition-colors duration-150 ease-out motion-reduce:transition-none",
                            "-mx-3 flex min-h-11 cursor-pointer flex-col gap-2.5 rounded-xl px-3 py-2.5 text-left",
                            "hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring",
                            "focus-visible:outline-none sm:py-3",
                            degraded && "bg-warning/5 hover:bg-warning/15",
                            selectedOccurrenceKey === occurrence.occurrenceKey && "bg-muted/60 ring-1 ring-ring",
                          )}
                        >
                          <ScheduleLedgerEventBody occurrence={occurrence} constrainCopy />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            )
          })}
        </div>
      )}
    </ScrollArea>
  )
}
