"use client"

import { useState } from "react"
import type { BotCloneSummary } from "@alook/shared"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./dm-sidebar-bot-tasks.module.css"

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
      className={cn(styles.folder, className)}
    >
      <ul className={styles.list}>
        {visibleTasks.map((task) => {
          const working = task.status === "working"
          return (
            <li
              key={task.id}
              data-slot="dm-bot-tasks-row"
              data-task-status={task.status}
              data-testid={tid.dmBotTasksRow(task.id)}
              title={`${working ? "Working" : "Idle"} — ${task.purpose}`}
              className={styles.row}
            >
              <span aria-hidden="true" className={styles.indicator}>
                {working ? (
                  <svg
                    data-slot="dm-bot-task-spinner"
                    viewBox="0 0 14 14"
                    fill="none"
                    className={styles.spinner}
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
                    data-slot="dm-bot-task-idle-dot"
                    className={styles.idleDot}
                  />
                )}
              </span>
              <span className="sr-only">{working ? "Working:" : "Idle:"}</span>
              <span
                data-slot="dm-bot-tasks-purpose"
                className={cn(
                  styles.purpose,
                  working ? styles.purposeWorking : styles.purposeIdle,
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
          className={styles.showMore}
        >
          {showAll ? "Show fewer" : "Show more"}
        </button>
      )}
    </div>
  )
}
