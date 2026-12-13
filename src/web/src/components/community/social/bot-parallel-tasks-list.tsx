"use client"

import type { BotCloneSummary } from "@alook/shared"
import { Activity } from "@/components/icons/lucide"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { formatParallelTaskElapsed, useParallelTaskClockMs } from "@/hooks/community/use-bot-clones"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { EmptyState } from "../empty-state"
import styles from "./bot-parallel-tasks-list.module.css"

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
            <div className="flex flex-col divide-y divide-border/50">
              {orderedTasks.map((task) => {
                const isWorking = task.status === "working"
                const elapsed = formatParallelTaskElapsed(
                  isWorking ? (task.workingSince ?? task.createdAt) : task.createdAt,
                  clockMs,
                )
                const metaParts = [
                  task.model?.trim() || null,
                  isWorking ? null : "Idle",
                  elapsed || null,
                ].filter((part): part is string => Boolean(part))

                return (
                  <article
                    key={task.id}
                    data-testid={tid.botMarkStickerTaskRow(task.id)}
                    data-status={task.status}
                    className={cn(
                      "min-w-0",
                      compact ? "px-3 py-2.5" : "px-3.5 py-3",
                    )}
                  >
                    <div className="flex items-start gap-2.5">
                      <span
                        data-slot={isWorking ? "bot-working-badge-led" : "bot-parallel-task-idle-dot"}
                        aria-hidden="true"
                        className={cn(
                          "mt-1.5 inline-block size-1.5 shrink-0 rounded-full",
                          isWorking ? "bg-status-online" : "bg-muted-foreground/40",
                        )}
                      />
                      <div className="min-w-0 flex-1">
                        <p
                          className={cn(
                            styles.purpose,
                            "wrap-break-word",
                            isWorking ? "font-medium text-foreground" : "text-muted-foreground",
                          )}
                        >
                          {task.purpose}
                        </p>
                        {metaParts.length > 0 && (
                          <div className={cn(styles.meta, "mt-1 truncate text-muted-foreground")}>
                            {metaParts.join(" · ")}
                          </div>
                        )}
                      </div>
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
