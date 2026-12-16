"use client"

import type { BotCloneSummary } from "@alook/shared"
import { Activity } from "@/components/icons/lucide"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { formatParallelTaskElapsed, useParallelTaskClockMs } from "@/hooks/community/use-bot-clones"
import { formatMessageTime } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { EmptyState } from "../empty-state"

export function sortParallelTasks(tasks: readonly BotCloneSummary[]): BotCloneSummary[] {
  return [...tasks].sort((a, b) => (a.status === b.status ? 0 : a.status === "working" ? -1 : 1))
}

export function BotParallelTasksList({
  tasks,
  nowMs,
  emptyLabel = "No parallel tasks",
  emptyDescription,
  compact = false,
  className,
  viewportClassName,
}: {
  tasks: readonly BotCloneSummary[]
  nowMs?: number
  emptyLabel?: string
  emptyDescription?: string
  compact?: boolean
  className?: string
  viewportClassName?: string
}) {
  const orderedTasks = sortParallelTasks(tasks)
  const hasWorkingTasks = orderedTasks.some((task) => task.status === "working")
  const liveNowMs = useParallelTaskClockMs(hasWorkingTasks && nowMs === undefined)
  const clockMs = nowMs ?? liveNowMs

  return (
    <ScrollAreaRoot className={cn("min-h-0 flex-1", className)}>
      <ScrollAreaViewport
        aria-label="Parallel tasks"
        className={cn(
          "size-full rounded-b-xl overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4",
          viewportClassName,
        )}
      >
        <ScrollAreaContent className="flex min-h-full flex-col px-2 pt-0.5 pb-2">
          {orderedTasks.length === 0 ? (
            <div className={compact ? "py-4" : "flex flex-1 flex-col items-center justify-center px-4 *:data-[slot=empty-state]:py-2"}>
              <EmptyState
                icon={Activity}
                label={emptyLabel}
                description={emptyDescription}
              />
            </div>
          ) : (
            <ul className="flex flex-col divide-y divide-border/40">
              {orderedTasks.map((task) => {
                const isWorking = task.status === "working"
                const timestamp = isWorking ? (task.workingSince ?? task.createdAt) : task.createdAt
                const elapsed = formatParallelTaskElapsed(timestamp, clockMs)
                const startedAtLabel = formatMessageTime(timestamp)

                return (
                  <li
                    key={task.id}
                    data-testid={tid.botMarkStickerTaskRow(task.id)}
                    data-status={task.status}
                    className="flex min-w-0 flex-col gap-1 px-2 py-2.5 transition-colors duration-150 first:pt-2 hover:bg-accent/40"
                  >
                    <div className="flex min-w-0 items-center justify-between gap-2 text-xs leading-normal text-muted-foreground">
                      <span className="inline-flex shrink-0 items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            isWorking ? "bg-(--status-online)" : "bg-muted-foreground/45",
                          )}
                        />
                        <span className={cn(isWorking ? "font-medium text-foreground" : "text-muted-foreground")}>
                          {isWorking ? "Running" : "Idle"}
                        </span>
                        {elapsed && (
                          <>
                            <span aria-hidden="true" className="text-muted-foreground/50">·</span>
                            <time
                              dateTime={timestamp}
                              data-slot="parallel-task-elapsed"
                              className="font-mono tabular-nums text-muted-foreground"
                            >
                              {elapsed}
                            </time>
                          </>
                        )}
                      </span>
                      {startedAtLabel && (
                        <time
                          dateTime={timestamp}
                          data-slot="parallel-task-started-at"
                          className="min-w-0 truncate tabular-nums text-muted-foreground/80"
                          suppressHydrationWarning
                        >
                          {isWorking ? `Started ${startedAtLabel}` : `Created ${startedAtLabel}`}
                        </time>
                      )}
                    </div>
                    <p
                      data-slot="parallel-task-description"
                      title={task.purpose}
                      className={cn(
                        "m-0 line-clamp-2 min-w-0 w-full text-sm leading-snug wrap-anywhere",
                        isWorking ? "font-medium text-foreground" : "text-foreground/80",
                      )}
                    >
                      {task.purpose}
                    </p>
                  </li>
                )
              })}
            </ul>
          )}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar />
    </ScrollAreaRoot>
  )
}
