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
import { BotTaskSpinner } from "./bot-task-spinner"
import styles from "./dm-sidebar-bot-tasks.module.css"

const DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT = 5

export const isNavigableSidechatId = (id: string) => id.trim().length > 0 && !/^c_[0-9a-f]{16}$/.test(id)

export type BotSidechatRowItem = BotCloneSummary & { unread?: boolean; historical?: boolean }

export function DmSidebarBotTasksFolder({
  botId,
  tasks,
  expanded,
  defaultShowAll = false,
  fallbackModelProvider = null,
  fallbackModelLabel = null,
  activeSidechatId = null,
  onOpenSidechat,
  testIds,
  className,
}: {
  botId: string
  tasks: readonly BotSidechatRowItem[]
  expanded: boolean
  defaultShowAll?: boolean
  fallbackModelProvider?: string | null
  fallbackModelLabel?: string | null
  activeSidechatId?: string | null
  onOpenSidechat?: (channelId: string) => void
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
  const activeInOverflow = Boolean(
    activeSidechatId && hasOverflow && !showAll
    && tasks.slice(DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT).some((task) => task.id === activeSidechatId),
  )
  const visibleTasks = showAll || !hasOverflow || activeInOverflow ? tasks : tasks.slice(0, DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT)
  const parentProvider = resolveKnownRuntimeLogoProvider(fallbackModelProvider)
  const parentDisplayModel = formatSessionModelLabel(fallbackModelProvider, fallbackModelLabel)

  return (
    <div
      id={folderId}
      data-slot="dm-bot-tasks-folder"
      data-testid={folderId}
      role="region"
      aria-label="Sidechats"
      className={cn(styles.folder, className)}
    >
      <ul data-slot="dm-bot-tasks-list" className={styles.list}>
        {visibleTasks.map((task) => {
          const working = task.status === "working"
          const isActive = Boolean(activeSidechatId && task.id === activeSidechatId)
          const showUnread = Boolean(task.unread && !isActive)
          const interactive = Boolean(onOpenSidechat && isNavigableSidechatId(task.id))
          const { modelProvider, displayModelLabel, modelTitle } = task.historical
            ? { modelProvider: null, displayModelLabel: null, modelTitle: undefined }
            : resolveTaskModelDisplay(task, fallbackModelProvider, fallbackModelLabel)
          const isCrossModel = Boolean(
            (parentProvider && modelProvider && modelProvider !== parentProvider)
            || (parentDisplayModel && displayModelLabel && displayModelLabel !== parentDisplayModel),
          )
          const RowTag = interactive ? "button" : "div"
          return (
            <li key={task.id} className="flex min-w-0">
              <RowTag
                {...(interactive ? {
                  type: "button" as const, "aria-current": isActive ? ("page" as const) : undefined,
                  onClick: () => onOpenSidechat!(task.id),
                } : {})}
                data-slot="dm-bot-tasks-row" data-task-status={task.status} data-active={isActive ? "true" : undefined}
                data-testid={testIds ? testIds.row(task.id) : tid.dmBotTasksRow(task.id)}
                title={`${working ? "Working" : "Idle"} — ${task.purpose}`}
                className={cn(
                  styles.row, "w-full min-w-0 border-0 bg-transparent text-left text-inherit",
                  interactive && cn(
                    styles.rowHover,
                    "cursor-pointer transition-colors duration-150 motion-reduce:transition-none",
                    "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                  ),
                  isActive && cn(styles.rowActive, "bg-sidebar-accent text-foreground"),
                )}
              >
                <span aria-hidden="true" className={styles.indicator}>
                  {working ? <BotTaskSpinner /> : <span data-slot="dm-bot-task-idle-dot" className={styles.idleDot} />}
                </span>
                <span className="sr-only">{working ? "Working:" : "Idle:"}</span>
                <span className={styles.body}>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      data-slot="dm-bot-tasks-purpose"
                      className={cn(
                        styles.purpose, "flex-1",
                        isActive || showUnread
                          ? "font-medium text-foreground"
                          : cn("font-normal", working ? styles.purposeWorking : styles.purposeIdle),
                      )}
                    >{task.purpose}</span>
                    {showUnread && (
                      <span data-slot="dm-bot-sidechat-unread" aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />
                    )}
                  </span>
                  {(modelProvider || displayModelLabel) && (
                    <span
                      data-slot="dm-bot-task-meta" data-cross-model={isCrossModel ? "true" : undefined} title={modelTitle}
                      className={cn(styles.meta, isCrossModel && styles.metaCrossModel, !working && styles.metaIdle)}
                    >
                      {modelProvider && (
                        <span data-slot="dm-bot-task-model-icon" data-provider={modelProvider} aria-hidden="true"
                          className={styles.metaIcon}>
                          <ProviderLogo provider={modelProvider} className="size-2.75 shrink-0" />
                        </span>
                      )}
                      {displayModelLabel && (
                        <span data-slot="dm-bot-task-model-label" className={styles.metaLabel}>{displayModelLabel}</span>
                      )}
                    </span>
                  )}
                </span>
              </RowTag>
            </li>
          )
        })}
      </ul>
      {hasOverflow && !activeInOverflow && (
        <button
          type="button"
          data-slot="dm-bot-tasks-show-more"
          data-testid={testIds?.showMore ?? tid.dmBotTasksShowMore(botId)}
          onClick={() => setShowAll((prev) => !prev)}
          className={cn(
            styles.showMore,
            "transition-colors duration-150 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center motion-reduce:transition-none",
          )}
        >
          {showAll ? "Show fewer" : "Show more"}
        </button>
      )}
    </div>
  )
}
