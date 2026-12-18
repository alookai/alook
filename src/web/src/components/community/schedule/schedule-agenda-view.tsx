"use client"

import { useMemo, type ReactNode } from "react"
import { CalendarDays, Check } from "@/components/icons/lucide"
import { EmptyState } from "@/components/community/empty-state"
import { ScrollArea } from "@/components/ui/scroll-area"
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
  return (
    <>
      <div
        data-slot="schedule-agenda-header"
        className="flex min-w-0 items-center justify-between gap-2"
      >
        <span className="flex shrink-0 items-center gap-2 font-mono text-xs font-medium tabular-nums text-muted-foreground">
          <ScheduleBotDot actorId={event.creator.id} />
          <span>{formatOccurrenceTime(occurrence)}</span>
        </span>
        <span
          data-slot="schedule-agenda-actor"
          className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
        >
          <ScheduleActorAvatar actor={event.creator} size={18} />
          <span className="truncate font-medium text-foreground/85">
            {event.creator.name}
          </span>
        </span>
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <div className="text-sm leading-snug font-medium text-foreground">{event.title}</div>
        {event.description ? (
          <p className={cn("line-clamp-2 text-xs leading-relaxed text-muted-foreground", constrainCopy && "max-w-2xl")}>
            {event.description}
          </p>
        ) : null}
      </div>

      {ack.ackResult ? (
        <div
          data-schedule-ack-result="preview"
          className={cn(
            "flex items-start gap-1.5 rounded-md border border-border/55 bg-muted/40 px-2.5 py-1.5 text-xs leading-relaxed text-foreground/85 dark:bg-white/5",
            constrainCopy && "max-w-2xl",
          )}
        >
          <Check className="mt-0.5 size-3.5 shrink-0 text-approval-pass" aria-hidden />
          <p className="min-w-0 flex-1 line-clamp-2 whitespace-pre-wrap wrap-break-word">
            {ack.ackResult}
          </p>
        </div>
      ) : null}

      <div
        data-slot="schedule-agenda-footer"
        className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 pt-0.5 text-xs text-muted-foreground"
      >
        <ScheduleSourceRefPill source={event.sourceMessage} />
        <div className="flex flex-wrap items-center gap-1.5">
          <ScheduleRecurrenceBadge recurrence={event.recurrence} compact={compactBadges} />
          <ScheduleSourceStatusBadge source={event.sourceMessage} runStatus={runStatus} compact={compactBadges} />
          <ScheduleRunStatusBadge status={runStatus} />
        </div>
      </div>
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
          className={cn("flex flex-col divide-y divide-border/70 pb-6", rangeMotionClass)}
        >
          {groups.map((group) => {
            const heading = formatAgendaDayLabel(group.date, now)
            return (
              <section
                key={group.dayKey}
                aria-label={`${heading.primary} ${heading.secondary}`}
                className="grid min-w-0 gap-2 px-4 py-4 sm:grid-cols-[11rem_minmax(0,1fr)] sm:gap-6 sm:px-6 sm:py-5"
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
                        "text-sm leading-tight font-semibold tabular-nums",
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

                <div className="flex min-w-0 flex-col divide-y divide-border/40">
                  {group.items.map((occurrence) => {
                    const { event } = occurrence
                    const runStatus = occurrence.runStatus ?? event.lastExecution?.status ?? null
                    const degraded = !event.sourceMessage.accessible || runStatus === "blocked_access"
                    return (
                      <div key={occurrence.occurrenceKey} className="py-1 first:pt-0 last:pb-0">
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
                            "-mx-3 flex min-h-11 cursor-pointer flex-col gap-2 rounded-xl px-3 py-2.5 text-left hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:py-3",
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
