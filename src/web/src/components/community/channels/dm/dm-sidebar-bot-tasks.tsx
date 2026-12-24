"use client"

import { useMemo, useState } from "react"
import type { BotCloneSummaryWithSidechat } from "@alook/shared"
import { ProviderLogo } from "@/components/brand/provider-logo"
import {
  botSidechatItemFromLiveTask,
  type BotSidechatItem,
} from "@/lib/community/bots/bot-sidechats"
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
  sidechats,
  expanded,
  defaultShowAll = false,
  fallbackModelProvider = null,
  fallbackModelLabel = null,
  activeSidechatId = null,
  pendingItemKey = null,
  pendingItemKeys,
  onOpenSidechat,
  testIds,
  className,
}: {
  botId: string
  tasks?: readonly BotCloneSummaryWithSidechat[]
  sidechats?: readonly BotSidechatItem[]
  expanded: boolean
  defaultShowAll?: boolean
  fallbackModelProvider?: string | null
  fallbackModelLabel?: string | null
  activeSidechatId?: string | null
  pendingItemKey?: string | null
  pendingItemKeys?: ReadonlySet<string>
  onOpenSidechat?: (item: BotSidechatItem) => void
  testIds?: {
    folder: string
    row: (rowId: string) => string
    showMore: string
  }
  className?: string
}) {
  const [showAll, setShowAll] = useState(defaultShowAll)
  const items = useMemo<readonly BotSidechatItem[]>(
    () => sidechats ?? (tasks ? tasks.map((task) => botSidechatItemFromLiveTask(task)) : []),
    [sidechats, tasks],
  )
  if (!expanded || items.length === 0) return null

  const folderId = testIds?.folder ?? tid.dmBotTasksFolder(botId)
  const hasOverflow = items.length > DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT
  const activeHiddenInOverflow = Boolean(
    activeSidechatId
    && hasOverflow
    && !showAll
    && items.slice(DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT).some((item) => item.channelId === activeSidechatId),
  )
  const visibleItems = showAll || !hasOverflow || activeHiddenInOverflow
    ? items
    : items.slice(0, DM_SIDEBAR_BOT_TASKS_DEFAULT_LIMIT)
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
      <div className={styles.bay}>
        <ul data-slot="dm-bot-tasks-list" className={styles.list}>
          {visibleItems.map((item) => {
            const working = item.status === "working"
            const isPending = Boolean(pendingItemKeys?.has(item.key) || pendingItemKey === item.key)
            const isActive = Boolean(activeSidechatId && item.channelId === activeSidechatId)
            const showUnread = item.unread && !isActive
            const isLiveBacked = Boolean(item.cloneId)
            const { modelProvider, displayModelLabel, modelTitle } = isLiveBacked
              ? resolveTaskModelDisplay(
                  { backend: item.backend, model: item.model },
                  fallbackModelProvider,
                  fallbackModelLabel,
                )
              : { modelProvider: null, displayModelLabel: null, modelTitle: undefined }
            const isCrossModel = Boolean(
              (parentProvider && modelProvider && modelProvider !== parentProvider)
              || (parentDisplayModel && displayModelLabel && displayModelLabel !== parentDisplayModel),
            )
            const rowTestId = testIds ? testIds.row(item.rowId) : tid.dmBotTasksRow(item.rowId)
            const rowTitle = `${working ? "Working" : "Idle"} — ${item.title}`

            const rowBody = (
              <>
                <span aria-hidden="true" className={styles.indicator}>
                  <BotTaskStatusIndicator working={working || isPending} />
                </span>
                <span className="sr-only">{working ? "Working:" : "Idle:"}</span>
                <span className={styles.body}>
                  <span className={styles.titleRow}>
                    <span
                      data-slot="dm-bot-tasks-purpose"
                      className={cn(
                        styles.purpose,
                        isActive
                          ? styles.purposeActive
                          : showUnread
                            ? styles.purposeUnread
                            : working
                              ? styles.purposeWorking
                              : styles.purposeIdle,
                      )}
                    >
                      {item.title}
                    </span>
                    {showUnread && (
                      <span
                        data-slot="dm-bot-sidechat-unread"
                        aria-label="Unread"
                        className={styles.unreadDot}
                      />
                    )}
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
                </span>
              </>
            )

            return (
              <li key={item.key} className={styles.rowItem}>
                {onOpenSidechat ? (
                  <button
                    type="button"
                    data-slot="dm-bot-tasks-row"
                    data-task-status={item.status}
                    data-active={isActive ? "true" : undefined}
                    aria-current={isActive ? "page" : undefined}
                    aria-busy={isPending || undefined}
                    data-testid={rowTestId}
                    title={rowTitle}
                    disabled={isPending}
                    onClick={() => onOpenSidechat(item)}
                    className={cn(
                      styles.row,
                      styles.rowInteractive,
                      isActive && styles.rowActive,
                    )}
                  >
                    {rowBody}
                  </button>
                ) : (
                  <div
                    data-slot="dm-bot-tasks-row"
                    data-task-status={item.status}
                    data-active={isActive ? "true" : undefined}
                    data-testid={rowTestId}
                    title={rowTitle}
                    className={cn(styles.row, isActive && styles.rowActive)}
                  >
                    {rowBody}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </div>
      {hasOverflow && !activeHiddenInOverflow && (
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
