"use client"

import { Fragment, useId, useMemo, useState } from "react"
import { ChevronRight, X } from "@/components/icons/lucide"
import { InlineMarkdown } from "@/components/community/messages/markdown/inline-marks"
import { IconButton } from "@/components/ui/icon-button"
import {
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { useCommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useCanonicalServersById } from "@/lib/community-db/projections"
import { formatRelativeTime } from "@/lib/community/format-time"
import {
  formatTaskBotLabel,
  formatTaskLocationLabel,
  formatTaskPreviewText,
  formatTaskTitle,
  groupTasksByPriority,
  type BotTask,
  type BotTaskOverviewGroupKey,
} from "@/lib/community/models/bot-task"
import { RAIL_DOCK_TID } from "@/lib/community/rail/rail-dock-preference"
import { cn } from "@/lib/utils"
import styles from "./message-task-pill.module.css"
import { BotAvatarStack, TaskStatusGlyph, TaskWaitingOn } from "./task-status-indicator"

const MAX_VISIBLE_ROWS = 5

const OVERVIEW_GROUP_LABELS: Record<BotTaskOverviewGroupKey, string> = {
  blocked_by_you: "Blocked by you",
  blocked: "Blocked",
  running: "Running",
  hold: "On hold",
}

function compactTime(iso: string): string {
  return formatRelativeTime(iso).replace(" ago", "")
}

type FlatTaskRowProps = {
  task: BotTask
  groupKey: BotTaskOverviewGroupKey
  viewerUserId?: string | null
  serverName?: string | null
  onSelect: () => void
}

function FlatTaskRow({
  task,
  groupKey,
  viewerUserId,
  serverName,
  onSelect,
}: FlatTaskRowProps) {
  const isBlockedByYou = groupKey === "blocked_by_you"
  const isBlocked = task.status === "blocked"
  const isHold = task.status === "hold"
  const cleanTitle = useMemo(() => formatTaskTitle(task), [task])
  const cleanNote = useMemo(
    () => (task.latestNote?.trim() ? formatTaskPreviewText(task.latestNote) : null),
    [task.latestNote],
  )
  const location = useMemo(() => formatTaskLocationLabel(task, serverName), [serverName, task])
  const botNames = formatTaskBotLabel(task.participants) || null
  const waitingOnBlockers = useMemo(() => {
    if (!isBlocked) return undefined
    if (!isBlockedByYou) return task.blockedBy
    return task.blockedBy?.filter((b) => b.id !== viewerUserId)
  }, [isBlocked, isBlockedByYou, task.blockedBy, viewerUserId])

  return (
    <button
      type="button"
      data-slot="overview-task-row"
      data-testid={`overview-task-row-${task.id}`}
      data-task-status={task.status}
      data-blocked-by-you={isBlockedByYou ? "true" : undefined}
      onClick={onSelect}
      className={styles.overviewRow}
    >
      <span className={styles.overviewRowIndicator}>
        <TaskStatusGlyph
          status={task.status}
          size="sm"
          className={isBlocked && !isBlockedByYou ? "opacity-75" : undefined}
        />
      </span>

      <div className={styles.overviewRowBody}>
        <div className={styles.overviewRowTitleLine}>
          <div className={cn(styles.overviewRowTitle, "line-clamp-2 wrap-anywhere")}>
            <InlineMarkdown text={cleanTitle} />
          </div>
          <time
            dateTime={task.updatedAt}
            className={styles.overviewRowTime}
            suppressHydrationWarning
          >
            {compactTime(task.updatedAt)}
          </time>
        </div>

        <p
          className={cn(
            styles.overviewRowNote,
            "line-clamp-1 wrap-anywhere",
            isBlocked
              ? "text-foreground/80"
              : cleanNote
                ? "text-muted-foreground"
                : "italic text-muted-foreground/70",
          )}
        >
          {cleanNote ? <InlineMarkdown text={cleanNote} /> : isHold ? "On hold" : "Working…"}
        </p>

        <div className={styles.overviewRowMeta}>
          {botNames && (
            <>
              <BotAvatarStack participants={task.participants} size={15} />
              <span className="max-w-24 min-w-0 shrink truncate font-sans font-medium text-foreground/80 sm:max-w-28">
                {botNames}
              </span>
              <span aria-hidden="true" className="shrink-0 text-muted-foreground/45">·</span>
            </>
          )}
          <span className="min-w-0 truncate" title={location}>
            {location}
          </span>
        </div>

        {isBlocked && (
          <TaskWaitingOn
            blockers={waitingOnBlockers}
            prefix={isBlockedByYou ? "Also waiting on" : "Waiting on"}
            dataSlot="overview-task-waiting-on"
            avatarSize={14}
            className={styles.overviewRowWaiting}
            nameClassName="text-foreground/85"
          />
        )}
        {isHold && (
          <TaskWaitingOn
            blockers={task.holdBy}
            prefix="Held by"
            dataSlot="overview-task-held-by"
            avatarSize={14}
            className={styles.overviewRowWaiting}
            nameClassName="text-foreground/85"
          />
        )}
      </div>
    </button>
  )
}

type TaskRowsListProps = {
  tasks: readonly BotTask[]
  groupKey: BotTaskOverviewGroupKey
  viewerUserId?: string | null
  serverNameFor: (task: BotTask) => string | undefined
  expanded: boolean
  isPreview: boolean
  onToggleShowAll: (key: BotTaskOverviewGroupKey) => void
  onSelectTask: (task: BotTask) => void
}

function TaskRowsList({
  tasks,
  groupKey,
  viewerUserId,
  serverNameFor,
  expanded,
  isPreview,
  onToggleShowAll,
  onSelectTask,
}: TaskRowsListProps) {
  const visible = expanded ? tasks : tasks.slice(0, MAX_VISIBLE_ROWS)
  const hidden = tasks.length - visible.length
  return (
    <div className="flex flex-col gap-1.5">
      {visible.map((t, index) => (
        <Fragment key={`${groupKey}:${t.id}`}>
          {index > 0 && visible[index - 1]!.status === "running" && t.status === "running" && (
            <Separator className="mx-2 w-auto bg-border/40" />
          )}
          <FlatTaskRow
            task={t}
            groupKey={groupKey}
            viewerUserId={viewerUserId}
            serverName={serverNameFor(t)}
            onSelect={() => {
              if (!isPreview) {
                trackAnalyticsEvent({
                  kind: "interaction",
                  name: "tasks_overview.open_task",
                  surface: "tasks_card",
                  target: groupKey,
                })
              }
              onSelectTask(t)
            }}
          />
        </Fragment>
      ))}
      {hidden > 0 && (
        <button
          type="button"
          data-testid={`overview-show-more-${groupKey}`}
          onClick={() => onToggleShowAll(groupKey)}
          className="min-h-11 rounded-lg px-2 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7 sm:py-1"
        >
          Show {hidden} more
        </button>
      )}
    </div>
  )
}

type BotTasksOverviewProps = {
  tasks: readonly BotTask[]
  onSelectTask: (task: BotTask) => void
  viewerUserId?: string | null
  showClose?: boolean
  onClose?: () => void
  className?: string
}

export function BotTasksOverview({
  tasks,
  onSelectTask,
  viewerUserId,
  showClose = false,
  onClose,
  className,
}: BotTasksOverviewProps) {
  const isPreview = useCommunityPreviewNavigation()
  const contextViewerId = useOptionalCurrentUserId()
  const resolvedViewerId = viewerUserId !== undefined ? viewerUserId : contextViewerId
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<BotTaskOverviewGroupKey>>(
    () => new Set(),
  )
  const groupListIdPrefix = useId()
  const [toggledGroups, setToggledGroups] = useState<
    Partial<Record<BotTaskOverviewGroupKey, boolean>>
  >({})
  const serversById = useCanonicalServersById()
  const serverNameFor = (task: BotTask) =>
    (task.serverId ? serversById.get(task.serverId)?.name : undefined)
    ?? task.serverName
    ?? undefined
  const activeTasks = useMemo(() => tasks.filter((t) => t.status !== "done"), [tasks])
  const hasBlocked = useMemo(
    () => activeTasks.some((t) => t.status === "blocked"),
    [activeTasks],
  )
  const hasHold = useMemo(
    () => activeTasks.some((t) => t.status === "hold"),
    [activeTasks],
  )
  const hasActiveNonHold = useMemo(
    () => activeTasks.some((t) => t.status !== "hold"),
    [activeTasks],
  )
  const showSectionHeaders = hasBlocked || hasHold
  const nonEmptyGroups = useMemo(
    () => groupTasksByPriority(activeTasks, resolvedViewerId).filter((g) => g.tasks.length > 0),
    [activeTasks, resolvedViewerId],
  )

  const expandGroup = (key: BotTaskOverviewGroupKey) =>
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      next.add(key)
      return next
    })

  const toggleGroupVisibility = (key: BotTaskOverviewGroupKey, currentlyExpanded: boolean) => {
    const nextExpanded = !currentlyExpanded
    setToggledGroups((prev) => ({ ...prev, [key]: nextExpanded }))
    if (!isPreview) {
      trackAnalyticsEvent({
        kind: "feature",
        name: "tasks_overview.toggle_group",
        surface: "tasks_card",
        target: `${key}.${nextExpanded ? "expand" : "collapse"}`,
      })
    }
  }

  return (
    <div
      data-slot="bot-tasks-overview"
      data-testid="bot-tasks-overview"
      className={cn(
        styles.overviewRoot,
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        className,
      )}
    >
      <header
        data-slot="bot-tasks-overview-header"
        className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-dashed border-border/60 px-4"
      >
        <h3
          data-slot="bot-tasks-overview-heading"
          className="min-w-0 shrink-0 font-brand text-xl leading-none font-bold tracking-tight text-foreground"
        >
          Tasks
        </h3>
        {showClose && onClose && (
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-slot="bot-tasks-overview-close"
            data-testid={RAIL_DOCK_TID.tasksClose}
            aria-label="Close tasks"
            tooltip="Close"
            className="relative isolate size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground max-sm:after:-inset-2 sm:size-6"
            onClick={onClose}
          >
            <X className="size-3.5" />
          </IconButton>
        )}
      </header>

      <ScrollAreaRoot className="min-h-0 flex-1 overflow-hidden">
        <ScrollAreaViewport
          data-slot="bot-tasks-overview-scroll"
          aria-label="Bot tasks"
          className="h-full max-h-[min(29rem,calc(100dvh-11rem))] w-full touch-pan-y overflow-x-hidden overflow-y-auto overscroll-y-contain rounded-b-2xl scroll-fade-y scroll-fade-4"
        >
          <ScrollAreaContent className="flex flex-col p-2">
            {activeTasks.length === 0 ? (
              <div
                data-slot="bot-tasks-overview-empty"
                className="flex flex-col items-center justify-center px-4 py-12 text-center"
              >
                <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                  When a bot takes something on, it shows up here.
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                {nonEmptyGroups.map((group, index) => {
                  const label = OVERVIEW_GROUP_LABELS[group.key]
                  const isBlockedByYouGroup = group.key === "blocked_by_you"
                  const isBlockedGroup = group.key === "blocked"
                  const isHoldGroup = group.key === "hold"
                  const groupTone = isBlockedByYouGroup
                    ? "focal"
                    : isBlockedGroup
                      ? "blocked"
                      : isHoldGroup
                        ? "hold"
                        : "running"
                  const defaultExpanded = isHoldGroup ? !hasActiveNonHold : true
                  const isGroupExpanded = showSectionHeaders
                    ? (toggledGroups[group.key] ?? defaultExpanded)
                    : true
                  const hasNextGroup = index < nonEmptyGroups.length - 1
                  const listId = `${groupListIdPrefix}-${group.key}`
                  return (
                    <section
                      key={group.key}
                      data-slot="overview-status-group"
                      data-task-group={group.key}
                      aria-label={label}
                      className="flex flex-col"
                    >
                      {showSectionHeaders && (
                        <button
                          type="button"
                          data-slot="overview-group-toggle"
                          data-testid={`overview-group-toggle-${group.key}`}
                          aria-expanded={isGroupExpanded}
                          aria-controls={isGroupExpanded ? listId : undefined}
                          onClick={() => toggleGroupVisibility(group.key, isGroupExpanded)}
                          className={cn(styles.overviewGroupToggle, isGroupExpanded && "mb-1")}
                        >
                          <span className={styles.overviewGroupLabelWrap}>
                            <span
                              aria-hidden="true"
                              data-dot-tone={groupTone}
                              className={styles.overviewStatusDot}
                            />
                            <span
                              data-slot="overview-group-heading"
                              data-group-tone={groupTone}
                              className={styles.overviewGroupTitle}
                            >
                              {label}
                            </span>
                          </span>
                          <span className={styles.overviewGroupTrailing}>
                            <span data-group-tone={groupTone} className={styles.overviewGroupCount}>
                              {group.tasks.length}
                            </span>
                            <span aria-hidden="true" className={styles.overviewGroupChevronWrap}>
                              <ChevronRight
                                data-expanded={isGroupExpanded ? "true" : undefined}
                                className={styles.overviewGroupChevron}
                              />
                            </span>
                          </span>
                        </button>
                      )}
                      {isGroupExpanded && (
                        <div
                          id={showSectionHeaders ? listId : undefined}
                          className={hasNextGroup ? "pb-2" : undefined}
                        >
                          <TaskRowsList
                            tasks={group.tasks}
                            groupKey={group.key}
                            viewerUserId={resolvedViewerId}
                            serverNameFor={serverNameFor}
                            expanded={expandedGroups.has(group.key)}
                            isPreview={isPreview}
                            onToggleShowAll={expandGroup}
                            onSelectTask={onSelectTask}
                          />
                        </div>
                      )}
                    </section>
                  )
                })}
              </div>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollAreaRoot>
    </div>
  )
}
