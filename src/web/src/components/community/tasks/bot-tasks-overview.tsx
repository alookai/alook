"use client"

import { Fragment, useMemo, useState } from "react"
import { X } from "@/components/icons/lucide"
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
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { BotAvatarStack, TaskStatusGlyph, TaskWaitingOn } from "./task-status-indicator"

const MAX_VISIBLE_ROWS = 5

const OVERVIEW_GROUP_LABELS: Record<BotTaskOverviewGroupKey, string> = {
  blocked_by_you: "Blocked by you",
  blocked: "Blocked",
  running: "Running",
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
      className={cn(
        "flex min-h-11 w-full min-w-0 cursor-pointer flex-col rounded-xl px-3 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        isBlockedByYou
          ? "bg-warning/12 ring-1 ring-inset ring-warning/25 hover:bg-warning/18 active:bg-warning/22 dark:bg-warning/14 dark:ring-warning/30 dark:hover:bg-warning/20 dark:active:bg-warning/24"
          : isBlocked
            ? "bg-muted/55 ring-1 ring-inset ring-border/45 hover:bg-accent/55 active:bg-accent/80 dark:bg-muted/80 dark:ring-border/70 dark:hover:bg-accent/55 dark:active:bg-accent/80"
            : "hover:bg-accent/55 active:bg-accent/80",
      )}
    >
      <div className="flex w-full min-w-0 items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {botNames && (
            <>
              <BotAvatarStack participants={task.participants} size={18} />
              <span className="max-w-28 min-w-0 shrink truncate font-medium text-foreground/85 sm:max-w-36">
                {botNames}
              </span>
              <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">·</span>
            </>
          )}
          <span className="min-w-0 truncate text-muted-foreground" title={location}>
            {location}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {isBlocked ? (
            <TaskStatusGlyph
              status="blocked"
              size="sm"
              className={isBlockedByYou ? undefined : "opacity-75"}
            />
          ) : (
            <TaskStatusGlyph status="running" size="sm" />
          )}
          <time
            dateTime={task.updatedAt}
            className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground"
            suppressHydrationWarning
          >
            {compactTime(task.updatedAt)}
          </time>
        </div>
      </div>

      <div className="mt-1.5 line-clamp-2 w-full min-w-0 wrap-anywhere text-sm font-semibold leading-snug text-foreground">
        <InlineMarkdown text={cleanTitle} />
      </div>

      <p
        className={cn(
          "mt-0.5 line-clamp-2 w-full min-w-0 wrap-anywhere text-xs leading-relaxed",
          isBlocked
            ? "text-foreground/80"
            : cleanNote
              ? "text-muted-foreground"
              : "italic text-muted-foreground/70",
        )}
      >
        {cleanNote ? <InlineMarkdown text={cleanNote} /> : "Working…"}
      </p>

      {isBlocked && (
        <TaskWaitingOn
          blockers={waitingOnBlockers}
          prefix={isBlockedByYou ? "Also waiting on" : "Waiting on"}
          dataSlot="overview-task-waiting-on"
          avatarSize={14}
          className="mt-1.5 flex w-full text-xs text-muted-foreground"
          nameClassName="text-foreground/85"
        />
      )}
    </button>
  )
}

type TaskRowsListProps = {
  tasks: readonly BotTask[]
  groupKey: BotTaskOverviewGroupKey
  viewerUserId?: string | null
  serverNameFor: (task: BotTask) => string | undefined
  expanded: boolean
  onToggleShowAll: (key: BotTaskOverviewGroupKey) => void
  onSelectTask: (task: BotTask) => void
}

function TaskRowsList({
  tasks,
  groupKey,
  viewerUserId,
  serverNameFor,
  expanded,
  onToggleShowAll,
  onSelectTask,
}: TaskRowsListProps) {
  const visible = expanded ? tasks : tasks.slice(0, MAX_VISIBLE_ROWS)
  const hidden = tasks.length - visible.length
  return (
    <div className="flex flex-col gap-1">
      {visible.map((t, index) => (
        <Fragment key={`${groupKey}:${t.id}`}>
          {index > 0 && visible[index - 1]!.status !== "blocked" && t.status !== "blocked" && (
            <Separator className="mx-3 w-auto bg-border/40" />
          )}
          <FlatTaskRow
            task={t}
            groupKey={groupKey}
            viewerUserId={viewerUserId}
            serverName={serverNameFor(t)}
            onSelect={() => {
              trackAnalyticsEvent({
                kind: "interaction",
                name: "tasks_overview.open_task",
                surface: "tasks_card",
                target: groupKey,
              })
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
          className="min-h-11 rounded-lg px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/55 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-8"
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
  hideActions?: boolean
  stacked?: boolean
  className?: string
}

export function BotTasksOverview({
  tasks,
  onSelectTask,
  viewerUserId,
  showClose = false,
  onClose,
  hideActions = false,
  stacked = false,
  className,
}: BotTasksOverviewProps) {
  const contextViewerId = useOptionalCurrentUserId()
  const resolvedViewerId = viewerUserId !== undefined ? viewerUserId : contextViewerId
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<BotTaskOverviewGroupKey>>(
    () => new Set(),
  )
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

  return (
    <div
      data-slot="bot-tasks-overview"
      data-testid="bot-tasks-overview"
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        className,
      )}
    >
      <header
        data-slot="combo-card-header"
        className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/50 px-4 sm:h-11"
      >
        <div className="flex min-w-0 items-baseline gap-2">
          <h3
            data-slot="active-sessions-section-heading"
            className="shrink-0 text-sm font-semibold tracking-tight text-foreground"
          >
            Tasks
          </h3>
          {activeTasks.length > 0 && (
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
              {activeTasks.length}
            </span>
          )}
        </div>
        {showClose && onClose && (
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-slot="active-sessions-close"
            data-testid={tid.serverRailActiveSessionsClose}
            aria-label="Close tasks"
            tooltip="Close"
            className={cn(
              "relative isolate size-7 shrink-0 rounded-lg text-muted-foreground transition-opacity duration-180 hover:bg-sidebar-accent hover:text-foreground motion-reduce:transition-none max-sm:after:-inset-2",
              hideActions && "pointer-events-none opacity-0",
            )}
            onClick={onClose}
          >
            <X className="size-3.5" />
          </IconButton>
        )}
      </header>

      <ScrollAreaRoot className="min-h-0 flex-1 overflow-hidden">
        <ScrollAreaViewport
          data-slot="combo-card-scroll"
          aria-label="Bot tasks"
          className={cn(
            "h-full w-full touch-pan-y overflow-x-hidden overflow-y-auto overscroll-y-contain rounded-b-2xl scroll-fade-y scroll-fade-4",
            !stacked && "max-h-[min(29rem,calc(100dvh-11rem))]",
          )}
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
              <div className="flex flex-col">
                {nonEmptyGroups.map((group, index) => {
                  const label = OVERVIEW_GROUP_LABELS[group.key]
                  const isBlockedByYouGroup = group.key === "blocked_by_you"
                  return (
                    <section
                      key={group.key}
                      data-slot="overview-status-group"
                      data-task-group={group.key}
                      aria-label={label}
                      className="flex flex-col"
                    >
                      {hasBlocked && (
                        <div
                          className={cn(
                            "mb-2 flex items-center justify-between px-3 text-xs",
                            isBlockedByYouGroup
                              ? "font-semibold text-warning"
                              : "font-medium text-muted-foreground",
                            index === 0 ? "mt-1" : "mt-4",
                          )}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            {isBlockedByYouGroup && (
                              <span
                                aria-hidden="true"
                                className="size-1.5 shrink-0 rounded-full bg-warning"
                              />
                            )}
                            <span>{label}</span>
                          </span>
                          <span
                            className={cn(
                              "font-mono text-xs tabular-nums",
                              isBlockedByYouGroup
                                ? "font-medium text-warning/85"
                                : "text-muted-foreground/80",
                            )}
                          >
                            {group.tasks.length}
                          </span>
                        </div>
                      )}
                      <TaskRowsList
                        tasks={group.tasks}
                        groupKey={group.key}
                        viewerUserId={resolvedViewerId}
                        serverNameFor={serverNameFor}
                        expanded={expandedGroups.has(group.key)}
                        onToggleShowAll={expandGroup}
                        onSelectTask={onSelectTask}
                      />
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
