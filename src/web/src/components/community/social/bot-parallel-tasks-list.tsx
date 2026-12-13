"use client"

import type { BotCloneSummary } from "@alook/shared"
import { Activity } from "@/components/icons/lucide"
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
          "size-full overflow-x-hidden overflow-y-auto overscroll-contain",
          viewportClassName,
        )}
      >
        <ScrollAreaContent className="flex min-h-full flex-col">
          {orderedTasks.length === 0 ? (
            <div className={compact ? "py-4" : "flex flex-1 flex-col items-center justify-center px-4 py-6"}>
              <EmptyState
                icon={Activity}
                label={emptyLabel}
                description={emptyDescription}
              />
            </div>
          ) : (
            <div className={cn("flex flex-col", compact ? "gap-1.5 p-2" : "gap-2 p-3")}>
              {orderedTasks.map((task) => {
                const isWorking = task.status === "working"
                const elapsed = formatParallelTaskElapsed(
                  isWorking ? (task.workingSince ?? task.createdAt) : task.createdAt,
                  clockMs,
                )
                return (
                  <article
                    key={task.id}
                    data-testid={tid.botMarkStickerTaskRow(task.id)}
                    data-status={task.status}
                    className={cn(
                      "min-w-0 rounded-lg border px-2.5 py-2 transition-colors",
                      isWorking
                        ? "border-border/80 bg-background/75"
                        : "border-border/50 bg-muted/35 opacity-70",
                    )}
                  >
                    <div className="flex items-start gap-2">
                      <span
                        data-slot={isWorking ? "bot-working-badge-led" : "bot-parallel-task-idle-dot"}
                        aria-hidden="true"
                        className={cn(
                          "mt-1.5 inline-block size-1.5 shrink-0 rounded-full",
                          isWorking ? "bg-status-online" : "bg-muted-foreground/45",
                        )}
                      />
                      <p className="min-w-0 flex-1 text-xs leading-relaxed font-medium wrap-break-word text-foreground">
                        {task.purpose}
                      </p>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-3.5">
                      <span
                        className={cn(
                          "inline-flex h-4.5 items-center rounded-full border px-1.5 font-mono text-xs leading-none",
                          isWorking
                            ? "border-status-online/40 bg-status-online/12 text-foreground"
                            : "border-border/70 bg-muted/60 text-muted-foreground",
                        )}
                      >
                        {isWorking ? "working" : "idle"}
                      </span>
                      {task.model && (
                        <span
                          className={cn(
                            "inline-flex h-4.5 items-center truncate rounded-full border border-border/70 bg-secondary/70 px-1.5 font-mono text-xs leading-none text-muted-foreground",
                            compact ? "max-w-36" : "max-w-44",
                          )}
                        >
                          {task.model}
                        </span>
                      )}
                      {elapsed && (
                        <span className="ml-auto shrink-0 font-mono text-xs leading-none text-muted-foreground tabular-nums">
                          {elapsed}
                        </span>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar />
    </ScrollAreaRoot>
  )
}
