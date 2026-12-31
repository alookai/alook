"use client"

import * as m from "#paraglide/messages"
import {
  community_bots_local_triggers_delete_loading,
} from "#paraglide/messages/community_bots_local_triggers_delete_loading"
import { community_channels_dm_chats_aria } from "#paraglide/messages/community_channels_dm_chats_aria"
import { community_channels_dm_loading_chats } from "#paraglide/messages/community_channels_dm_loading_chats"
import { community_channels_dm_tasks_idle_prefix } from "#paraglide/messages/community_channels_dm_tasks_idle_prefix"
import { community_channels_dm_tasks_show_fewer } from "#paraglide/messages/community_channels_dm_tasks_show_fewer"
import { community_channels_dm_tasks_show_more } from "#paraglide/messages/community_channels_dm_tasks_show_more"
import {
  community_channels_dm_tasks_working_prefix,
} from "#paraglide/messages/community_channels_dm_tasks_working_prefix"
import { community_shell_unread } from "#paraglide/messages/community_shell_unread"
import { useCallback, useRef, useState, type ReactElement } from "react"
import type { BotCloneSummary } from "@alook/shared"
import { Trash2 } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { OpenInNewTabMenuItem, useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { isSyntheticCloneId } from "@/hooks/community/use-bot-clones"
import { DELETE_BOT_CHAT_DIALOG_COPY } from "@/lib/community/channels/dm-cache"
import { dmHref } from "@/lib/community/navigation/community-route"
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

export const isNavigableSidechatId = (id: string) => id.trim().length > 0 && !isSyntheticCloneId(id)

export type BotSidechatRowItem = BotCloneSummary & { unread?: boolean; historical?: boolean }

function SidechatRowWithMenu({
  taskId, canOpenInTab, onRequestDelete, children,
}: {
  taskId: string
  canOpenInTab: boolean
  onRequestDelete?: (taskId: string) => void
  children: ReactElement
}) {
  const [menuActivated, setMenuActivated] = useState(false)
  const activateMenu = useCallback(() => { if (!menuActivated) setMenuActivated(true) }, [menuActivated])
  if (!canOpenInTab && !onRequestDelete) return children
  return (
    <ContextMenu>
      <ContextMenuTrigger
        onPointerEnter={activateMenu}
        onFocusCapture={activateMenu}
        onContextMenuCapture={activateMenu}
        onPointerDownCapture={activateMenu}
        onTouchStartCapture={activateMenu}
        onKeyDownCapture={activateMenu}
        render={<div className="flex w-full min-w-0" />}
      >
        {children}
      </ContextMenuTrigger>
      {menuActivated && (
        <ContextMenuContent className="w-44">
          <OpenInNewTabMenuItem href={dmHref(taskId)} />
          {onRequestDelete && (
            <ContextMenuItem
              variant="destructive"
              data-testid={tid.dmBotSidechatDelete(taskId)}
              onClick={() => onRequestDelete(taskId)}
            >
              <Trash2 className="size-4" />
              <span>{DELETE_BOT_CHAT_DIALOG_COPY.label}</span>
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}

export function DmSidebarBotTasksFolder({
  botId,
  tasks,
  expanded,
  loading = false,
  defaultShowAll = false,
  fallbackModelProvider = null,
  fallbackModelLabel = null,
  activeSidechatId = null,
  onOpenSidechat,
  onDeleteSidechat,
  onDeleteDialogOpenChange,
  testIds,
  className,
}: {
  botId: string
  tasks: readonly BotSidechatRowItem[]
  expanded: boolean
  loading?: boolean
  defaultShowAll?: boolean
  fallbackModelProvider?: string | null
  fallbackModelLabel?: string | null
  activeSidechatId?: string | null
  onOpenSidechat?: (channelId: string) => void
  onDeleteSidechat?: (channelId: string) => void | Promise<void>
  onDeleteDialogOpenChange?: (open: boolean) => void
  testIds?: {
    folder: string
    row: (taskId: string) => string
    showMore: string
  }
  className?: string
}) {
  const [showAll, setShowAll] = useState(defaultShowAll)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const deletingRef = useRef(false)
  const canOpenInTab = Boolean(useOptionalDesktopTabActions()?.openInTab)
  const setDeleteTarget = useCallback((nextId: string | null) => {
    setConfirmDeleteId(nextId)
    onDeleteDialogOpenChange?.(nextId !== null)
  }, [onDeleteDialogOpenChange])
  const showLoading = expanded && tasks.length === 0 && loading
  const showFolderList = expanded && (tasks.length > 0 || showLoading)
  if (!showFolderList && !confirmDeleteId) return null

  const confirmDelete = async () => {
    if (!confirmDeleteId || !onDeleteSidechat || deletingRef.current) return
    deletingRef.current = true
    setDeleting(true)
    try {
      await onDeleteSidechat(confirmDeleteId)
      setDeleteTarget(null)
    } catch {
      // Caller surfaces toastApiError; keep dialog open so user can retry or cancel.
    } finally {
      deletingRef.current = false
      setDeleting(false)
    }
  }

  const deleteDialog = confirmDeleteId ? (
    <ConfirmDialog
      open
      onOpenChange={(open) => { if (!open && !deleting) setDeleteTarget(null) }}
      title={DELETE_BOT_CHAT_DIALOG_COPY.title}
      description={DELETE_BOT_CHAT_DIALOG_COPY.description}
      confirmLabel={DELETE_BOT_CHAT_DIALOG_COPY.label}
      loadingLabel={community_bots_local_triggers_delete_loading()}
      loading={deleting}
      confirmDisabled={!onDeleteSidechat}
      confirmVariant="destructive"
      onConfirm={() => { void confirmDelete() }}
    />
  ) : null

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
    <>
      {showFolderList ? (
        <div
          id={folderId}
          data-slot="dm-bot-tasks-folder"
          data-testid={folderId}
          role="region"
          aria-label={community_channels_dm_chats_aria()}
          className={cn(styles.folder, className)}
        >
      {showLoading && (
        <span role="status" className="sr-only">
          {community_channels_dm_loading_chats()}
        </span>
      )}
      <ul
        data-slot="dm-bot-tasks-list"
        aria-busy={showLoading || undefined}
        className={styles.list}
      >
        {showLoading ? (
          (["w-3/5", "w-2/5"] as const).map((width) => (
            <li
              key={width}
              aria-hidden="true"
              data-slot="dm-bot-tasks-loading-row"
              className={cn(styles.row, styles.rowLoading)}
            >
              <span className={styles.indicator}><Skeleton className="size-1.5 rounded-full" /></span>
              <span className={styles.body}><Skeleton className={cn("h-3 rounded", width)} /></span>
            </li>
          ))
        ) : visibleTasks.map((task) => {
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
          const rowEl = (
            <RowTag
              {...(interactive ? {
                type: "button" as const, "aria-current": isActive ? ("page" as const) : undefined,
                onClick: () => onOpenSidechat!(task.id),
              } : {})}
              data-slot="dm-bot-tasks-row" data-task-status={task.status} data-active={isActive ? "true" : undefined}
              data-testid={testIds ? testIds.row(task.id) : tid.dmBotTasksRow(task.id)}
              title={m.community_channels_dm_bot_status_title({
                status: working
                  ? m.community_social_parallel_task_working()
                  : m.community_social_parallel_task_idle(),
                purpose: task.purpose,
              })}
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
              <span className="sr-only">
                {working
                  ? community_channels_dm_tasks_working_prefix()
                  : community_channels_dm_tasks_idle_prefix()}
              </span>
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
                    <span
                      data-slot="dm-bot-sidechat-unread"
                      aria-label={community_shell_unread()}
                      className="size-1.5 shrink-0 rounded-full bg-primary"
                    />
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
          )
          return (
            <li key={task.id} className="flex min-w-0">
              {interactive ? (
                <SidechatRowWithMenu
                  taskId={task.id}
                  canOpenInTab={canOpenInTab}
                  onRequestDelete={onDeleteSidechat ? setDeleteTarget : undefined}
                >
                  {rowEl}
                </SidechatRowWithMenu>
              ) : rowEl}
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
          {showAll ? community_channels_dm_tasks_show_fewer() : community_channels_dm_tasks_show_more()}
        </button>
      )}
        </div>
      ) : null}
      {deleteDialog}
    </>
  )
}
