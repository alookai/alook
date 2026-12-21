"use client"

import { useState } from "react"
import type { BotCloneSummary } from "@alook/shared"
import { ProviderLogo } from "@/components/brand/provider-logo"
import {
  formatSessionModelLabel,
  resolveKnownRuntimeLogoProvider,
  resolveTaskModelDisplay,
} from "@/lib/community/bots/model-logo-provider"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./dm-sidebar-bot-tasks.module.css"

const DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT = 5

export function BotTaskSpinner({
  dataSlot = "dm-bot-task-spinner",
  label,
}: {
  dataSlot?: string
  label?: string
} = {}) {
  return (
    <svg
      data-slot={dataSlot}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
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
  )
}

function BotTaskStatusIndicator({ working }: { working: boolean }) {
  return working ? (
    <BotTaskSpinner />
  ) : (
    <span
      data-slot="dm-bot-task-idle-dot"
      className={styles.idleDot}
    />
  )
}

export function DmSidebarBotTasksFolder({
  botId,
  tasks,
  expanded,
  defaultShowAll = false,
  fallbackModelProvider = null,
  fallbackModelLabel = null,
  testIds,
  className,
}: {
  botId: string
  tasks: readonly BotCloneSummary[]
  expanded: boolean
  defaultShowAll?: boolean
  fallbackModelProvider?: string | null
  fallbackModelLabel?: string | null
  testIds?: {
    folder: string
    row: (taskId: string) => string
    showMore: string
  }
  className?: string
}) {
  const [showAll, setShowAll] = useState(defaultShowAll)
  if (!expanded || tasks.length === 0) return null

  const folderId = testIds?.folder ?? tid.dmBotTasksFolder(botId)
  const hasOverflow = tasks.length > DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT
  const visibleTasks = showAll || !hasOverflow
    ? tasks
    : tasks.slice(0, DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT)
  const parentProvider = resolveKnownRuntimeLogoProvider(fallbackModelProvider)
  const parentDisplayModel = formatSessionModelLabel(fallbackModelProvider, fallbackModelLabel)

  return (
    <div
      id={folderId}
      data-slot="dm-bot-tasks-folder"
      data-testid={folderId}
      role="region"
      aria-label="Parallel tasks"
      className={cn(styles.folder, className)}
    >
      <ul data-slot="dm-bot-tasks-list" className={styles.list}>
        {visibleTasks.map((task) => {
          const working = task.status === "working"
          const { modelProvider, displayModelLabel, modelTitle } = resolveTaskModelDisplay(
            task,
            fallbackModelProvider,
            fallbackModelLabel,
          )
          const isCrossModel = Boolean(
            (parentProvider && modelProvider && modelProvider !== parentProvider)
            || (parentDisplayModel && displayModelLabel && displayModelLabel !== parentDisplayModel),
          )
          return (
            <li
              key={task.id}
              data-slot="dm-bot-tasks-row"
              data-task-status={task.status}
              data-testid={testIds ? testIds.row(task.id) : tid.dmBotTasksRow(task.id)}
              title={`${working ? "Working" : "Idle"} — ${task.purpose}`}
              className={styles.row}
            >
              <span aria-hidden="true" className={styles.indicator}>
                <BotTaskStatusIndicator working={working} />
              </span>
              <span className="sr-only">{working ? "Working:" : "Idle:"}</span>
              <div className={styles.body}>
                <span
                  data-slot="dm-bot-tasks-purpose"
                  className={cn(
                    styles.purpose,
                    working ? styles.purposeWorking : styles.purposeIdle,
                  )}
                >
                  {task.purpose}
                </span>
                {(modelProvider || displayModelLabel) && (
                  <span
                    data-slot="dm-bot-task-meta"
                    data-cross-model={isCrossModel ? "true" : undefined}
                    title={modelTitle}
                    className={cn(
                      styles.meta,
                      isCrossModel && styles.metaCrossModel,
                      !working && styles.metaIdle,
                    )}
                  >
                    {modelProvider && (
                      <span
                        data-slot="dm-bot-task-model-icon"
                        data-provider={modelProvider}
                        aria-hidden="true"
                        className={styles.metaIcon}
                      >
                        <ProviderLogo provider={modelProvider} className="size-2.75 shrink-0" />
                      </span>
                    )}
                    {displayModelLabel && (
                      <span data-slot="dm-bot-task-model-label" className={styles.metaLabel}>
                        {displayModelLabel}
                      </span>
                    )}
                  </span>
                )}
              </div>
            </li>
          )
        })}
      </ul>
      {hasOverflow && (
        <button
          type="button"
          data-slot="dm-bot-tasks-show-more"
          data-testid={testIds?.showMore ?? tid.dmBotTasksShowMore(botId)}
          onClick={() => setShowAll((prev) => !prev)}
          className={styles.showMore}
        >
          {showAll ? "Show fewer" : "Show more"}
        </button>
      )}
    </div>
  )
}
