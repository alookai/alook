"use client"

import type { BotCloneSummary } from "@alook/shared"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Activity } from "@/components/icons/lucide"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { formatParallelTaskElapsed, useParallelTaskClockMs } from "@/hooks/community/use-bot-clones"
import { resolveTaskModelDisplay } from "@/lib/community/bots/model-logo-provider"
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
  fallbackModelProvider = null,
  fallbackModelLabel = null,
  emptyLabel = "No parallel tasks",
  emptyDescription,
  compact = false,
  className,
  viewportClassName,
}: {
  tasks: readonly BotCloneSummary[]
  nowMs?: number
  fallbackModelProvider?: string | null
  fallbackModelLabel?: string | null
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
                const { modelProvider, displayModelLabel, modelTitle } = resolveTaskModelDisplay(
                  task,
                  fallbackModelProvider,
                  fallbackModelLabel,
                )
                const hasModel = Boolean(modelProvider || displayModelLabel)
                const showIdleLabel = !isWorking
                const showElapsedSep = Boolean(elapsed) && (hasModel || showIdleLabel)

                return (
                  <li
                    key={task.id}
                    data-testid={tid.botMarkStickerTaskRow(task.id)}
                    data-status={task.status}
                    className="flex min-w-0 items-start gap-2.5 px-2 py-2.5 transition-colors duration-150 first:pt-2 hover:bg-accent/40"
                  >
                    <span aria-hidden="true" className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                      {isWorking ? (
                        <svg
                          data-slot="parallel-task-spinner"
                          viewBox="0 0 14 14"
                          fill="none"
                          className="size-2.5 text-(--status-online) animate-spin motion-reduce:animate-none"
                        >
                          <circle
                            cx="7"
                            cy="7"
                            r="5"
                            stroke="currentColor"
                            strokeOpacity="0.22"
                            strokeWidth="1.9"
                          />
                          <path
                            d="M7 2a5 5 0 0 1 4.33 7.5"
                            stroke="currentColor"
                            strokeWidth="1.9"
                            strokeLinecap="round"
                          />
                        </svg>
                      ) : (
                        <span
                          data-slot="parallel-task-idle-dot"
                          className="size-1.25 rounded-full bg-muted-foreground/55"
                        />
                      )}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <p
                        data-slot="parallel-task-description"
                        title={task.purpose}
                        className={cn(
                          "m-0 line-clamp-2 min-w-0 w-full text-sm leading-snug wrap-anywhere",
                          isWorking ? "font-medium text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {task.purpose}
                      </p>
                      <div className="flex min-w-0 items-center justify-between gap-2 text-xs leading-tight text-muted-foreground">
                        <span data-slot="parallel-task-meta" className="flex min-w-0 items-center gap-1">
                          {hasModel && (
                            <span
                              data-slot="parallel-task-model"
                              title={modelTitle}
                              className={cn(
                                "inline-flex min-w-0 items-center gap-1 font-mono",
                                !isWorking && "opacity-55",
                              )}
                            >
                              {modelProvider && (
                                <span
                                  data-slot="parallel-task-model-icon"
                                  data-provider={modelProvider}
                                  aria-hidden="true"
                                  className="inline-flex size-3 shrink-0 items-center justify-center text-foreground/75"
                                >
                                  <ProviderLogo provider={modelProvider} className="size-3 shrink-0" />
                                </span>
                              )}
                              {displayModelLabel && (
                                <span data-slot="parallel-task-model-label" className="min-w-0 truncate">
                                  {displayModelLabel}
                                </span>
                              )}
                            </span>
                          )}
                          {showIdleLabel && (
                            <>
                              {hasModel && (
                                <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">·</span>
                              )}
                              <span className="shrink-0 text-muted-foreground/80">Idle</span>
                            </>
                          )}
                          {elapsed && (
                            <>
                              {showElapsedSep && (
                                <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">·</span>
                              )}
                              <time
                                dateTime={timestamp}
                                data-slot="parallel-task-elapsed"
                                className="shrink-0 font-mono tabular-nums text-muted-foreground"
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
                            className="shrink-0 tabular-nums text-muted-foreground/75"
                            suppressHydrationWarning
                          >
                            {startedAtLabel}
                          </time>
                        )}
                      </div>
                    </div>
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
