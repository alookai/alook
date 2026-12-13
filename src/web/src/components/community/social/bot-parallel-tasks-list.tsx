"use client"

import type { BotCloneSummary } from "@alook/shared"
import { Activity } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { formatParallelTaskElapsed, useParallelTaskClockMs } from "@/hooks/community/use-bot-clones"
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
          "size-full overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4",
          viewportClassName,
        )}
      >
        <ScrollAreaContent className="flex min-h-full flex-col px-2 pt-1 pb-3">
          {orderedTasks.length === 0 ? (
            <div className={compact ? "py-4" : "flex flex-1 flex-col items-center justify-center px-4 py-6"}>
              <EmptyState
                icon={Activity}
                label={emptyLabel}
                description={emptyDescription}
              />
            </div>
          ) : (
            <ul className="grid grid-cols-1 gap-y-0.5">
              {orderedTasks.map((task) => {
                const isWorking = task.status === "working"
                const timestamp = isWorking ? (task.workingSince ?? task.createdAt) : task.createdAt
                const elapsed = formatParallelTaskElapsed(timestamp, clockMs)

                return (
                  <li
                    key={task.id}
                    data-testid={tid.botMarkStickerTaskRow(task.id)}
                    data-status={task.status}
                    className="flex min-h-8 min-w-0 items-start gap-2 rounded-lg px-2 py-2 transition-colors duration-150 hover:bg-accent/50"
                  >
                    <span
                      className={cn(
                        "min-w-0 flex-1 line-clamp-2 text-sm leading-snug wrap-break-word",
                        isWorking ? "font-medium text-foreground" : "text-muted-foreground",
                      )}
                      title={task.purpose}
                    >
                      {task.purpose}
                    </span>
                    <span className="mt-0.5 inline-flex shrink-0 items-center gap-2 text-xs leading-normal text-muted-foreground">
                      <Badge
                        variant={isWorking ? "secondary" : "outline"}
                        className={cn(
                          "shrink-0 gap-1 px-1.5",
                          isWorking
                            ? "bg-(--status-online)/15 text-foreground"
                            : "text-muted-foreground",
                        )}
                      >
                        {isWorking && (
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full bg-(--status-online)"
                          />
                        )}
                        {isWorking ? "Running" : "Idle"}
                      </Badge>
                      {elapsed && (
                        <time
                          dateTime={timestamp}
                          className="tabular-nums"
                        >
                          {elapsed}
                        </time>
                      )}
                    </span>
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
