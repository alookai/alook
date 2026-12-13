"use client"

import { useState } from "react"
import type { BotCloneSummary } from "@alook/shared"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export const DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT = 5

export function DmSidebarBotTasksFolder({
  botId,
  tasks,
  expanded,
  defaultShowAll = false,
  className,
}: {
  botId: string
  tasks: readonly BotCloneSummary[]
  expanded: boolean
  defaultShowAll?: boolean
  className?: string
}) {
  const [showAll, setShowAll] = useState(defaultShowAll)
  if (!expanded || tasks.length === 0) return null

  const hasOverflow = tasks.length > DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT
  const visibleTasks = showAll || !hasOverflow
    ? tasks
    : tasks.slice(0, DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT)

  return (
    <div
      id={tid.dmBotTasksFolder(botId)}
      data-slot="dm-bot-tasks-folder"
      data-testid={tid.dmBotTasksFolder(botId)}
      role="region"
      aria-label="Parallel tasks"
      className={cn("flex flex-col gap-0.5 pt-0.5 pr-2 pb-1.5 pl-10", className)}
    >
      <ul className="flex flex-col gap-0.5">
        {visibleTasks.map((task) => {
          const working = task.status === "working"
          return (
            <li
              key={task.id}
              data-slot="dm-bot-tasks-row"
              data-task-status={task.status}
              data-testid={tid.dmBotTasksRow(task.id)}
              title={`${working ? "Working" : "Idle"} — ${task.purpose}`}
              className="flex min-h-6 items-center gap-2 rounded-md px-1.5 py-0.5"
            >
              <span
                aria-hidden="true"
                className="flex size-3.5 shrink-0 items-center justify-center"
              >
                {working ? (
                  <svg
                    data-slot="dm-bot-task-spinner"
                    viewBox="0 0 14 14"
                    fill="none"
                    className="size-3 text-status-online"
                  >
                    <circle
                      cx="7"
                      cy="7"
                      r="5"
                      stroke="currentColor"
                      strokeOpacity="0.22"
                      strokeWidth="1.75"
                    />
                    <path
                      d="M7 2a5 5 0 0 1 4.33 7.5"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                    />
                  </svg>
                ) : (
                  <span
                    data-slot="dm-bot-task-idle-dot"
                    className="size-1.5 rounded-full bg-muted-foreground/45"
                  />
                )}
              </span>
              <span className="sr-only">{working ? "Working:" : "Idle:"}</span>
              <span
                data-slot="dm-bot-tasks-purpose"
                className={cn(
                  "min-w-0 flex-1 truncate text-xs leading-normal",
                  working ? "font-medium text-foreground/90" : "text-muted-foreground",
                )}
              >
                {task.purpose}
              </span>
            </li>
          )
        })}
      </ul>
      {hasOverflow && (
        <button
          type="button"
          data-slot="dm-bot-tasks-show-more"
          data-testid={tid.dmBotTasksShowMore(botId)}
          onClick={() => setShowAll((prev) => !prev)}
          className="mt-0.5 self-start rounded px-1.5 py-0.5 text-xs font-medium leading-normal text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {showAll ? "Show fewer" : "Show more"}
        </button>
      )}
    </div>
  )
}
