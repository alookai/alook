"use client"

import { useMemo, useState } from "react"
import { Check, ChevronRight, ListFilter, X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { formatRelativeTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { TASK_STATUS_META, TaskStatusGlyph } from "./task-status-indicator"
import {
  countOpenBotTasks,
  groupTasksByBot,
  groupTasksByStatus,
  type BotTask,
  type TaskOverviewGroupBy,
} from "./task-types"
import styles from "./tasks.module.css"

const MAX_VISIBLE_ROWS = 5

function compactTime(iso: string): string {
  return formatRelativeTime(iso).replace(" ago", "")
}

function FlatTaskRow({
  task,
  showBotAvatar,
  selected,
  onSelect,
}: {
  task: BotTask
  showBotAvatar: boolean
  selected: boolean
  onSelect: () => void
}) {
  const showBlockerLine =
    (task.status === "needs_you" || task.status === "waiting") && Boolean(task.latestNote?.trim())

  return (
    <button
      type="button"
      data-slot="overview-task-row"
      data-testid={`overview-task-row-${task.id}`}
      data-task-status={task.status}
      data-selected={selected ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        styles.taskFlatRow,
        showBlockerLine ? "min-h-11" : "min-h-9.5 items-center",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
      )}
    >
      <span
        aria-hidden="true"
        className={cn("inline-flex shrink-0 items-center", showBlockerLine && "mt-0.75")}
      >
        <TaskStatusGlyph status={task.status} size="sm" />
      </span>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 truncate text-sm font-medium leading-snug text-foreground">
            {task.title}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {showBotAvatar && !showBlockerLine && (
              <Avatar
                label={task.botAvatar || avatarInitial(task.botName)}
                seed={task.botId}
                size={14}
              />
            )}
            <time
              dateTime={task.updatedAt}
              className="whitespace-nowrap text-xs tabular-nums text-muted-foreground/75"
              suppressHydrationWarning
            >
              {compactTime(task.updatedAt)}
            </time>
          </span>
        </div>

        {showBlockerLine && (
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
            {showBotAvatar && (
              <Avatar
                label={task.botAvatar || avatarInitial(task.botName)}
                seed={task.botId}
                size={14}
              />
            )}
            <p className="min-w-0 truncate text-xs leading-snug text-muted-foreground">
              {task.latestNote}
            </p>
          </div>
        )}
      </div>
    </button>
  )
}

export function BotTasksOverview({
  tasks,
  selectedTaskId = null,
  onSelectTask,
  groupBy: controlledGroupBy,
  onGroupByChange,
  showClose = false,
  onClose,
  isBackCard = false,
  initialFilterOpen = false,
  stacked = false,
  className,
}: {
  tasks: readonly BotTask[]
  selectedTaskId?: string | null
  onSelectTask: (task: BotTask) => void
  groupBy?: TaskOverviewGroupBy
  onGroupByChange?: (next: TaskOverviewGroupBy) => void
  showClose?: boolean
  onClose?: () => void
  isBackCard?: boolean
  initialFilterOpen?: boolean
  stacked?: boolean
  className?: string
}) {
  const [uncontrolledGroupBy, setUncontrolledGroupBy] = useState<TaskOverviewGroupBy>("status")
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null)
  const [onlyNeedsYou, setOnlyNeedsYou] = useState(false)
  const [filterOpen, setFilterOpen] = useState(initialFilterOpen)
  const [doneExpanded, setDoneExpanded] = useState(false)
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const [botDoneExpanded, setBotDoneExpanded] = useState<ReadonlySet<string>>(() => new Set())

  const groupBy = controlledGroupBy ?? uncontrolledGroupBy
  const setGroupBy = (next: TaskOverviewGroupBy) => {
    if (controlledGroupBy === undefined) setUncontrolledGroupBy(next)
    onGroupByChange?.(next)
  }

  const bots = useMemo(() => {
    const map = new Map<string, { id: string; name: string; avatar?: string; activeCount: number }>()
    for (const task of tasks) {
      let entry = map.get(task.botId)
      if (!entry) {
        entry = { id: task.botId, name: task.botName, avatar: task.botAvatar, activeCount: 0 }
        map.set(task.botId, entry)
      }
      if (task.status !== "done") entry.activeCount += 1
    }
    return [...map.values()].sort((a, b) => b.activeCount - a.activeCount || a.name.localeCompare(b.name))
  }, [tasks])

  const openTotalCount = useMemo(() => countOpenBotTasks(tasks), [tasks])

  const botScopedTasks = useMemo(
    () => (selectedBotId ? tasks.filter((task) => task.botId === selectedBotId) : tasks),
    [selectedBotId, tasks],
  )

  const needsYouCount = useMemo(
    () => botScopedTasks.reduce((sum, task) => (task.status === "needs_you" ? sum + 1 : sum), 0),
    [botScopedTasks],
  )

  const filteredTasks = useMemo(
    () => (onlyNeedsYou ? botScopedTasks.filter((task) => task.status === "needs_you") : botScopedTasks),
    [botScopedTasks, onlyNeedsYou],
  )

  const statusGroups = useMemo(() => groupTasksByStatus(filteredTasks), [filteredTasks])
  const botGroups = useMemo(() => groupTasksByBot(filteredTasks), [filteredTasks])

  const hasActiveFilter = groupBy !== "status" || selectedBotId !== null || onlyNeedsYou
  const activeFilterSummary = useMemo(() => {
    const parts: string[] = []
    if (selectedBotId) {
      const bot = bots.find((b) => b.id === selectedBotId)
      if (bot) parts.push(bot.name)
    }
    if (onlyNeedsYou) parts.push("Needs you")
    if (groupBy === "bot") parts.push("By bot")
    return parts.join(" · ")
  }, [bots, groupBy, onlyNeedsYou, selectedBotId])

  const toggleShowAll = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleBotDone = (botId: string) => {
    setBotDoneExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(botId)) next.delete(botId)
      else next.add(botId)
      return next
    })
  }

  const showBotAvatarInStatusView = bots.length > 1 && selectedBotId === null

  return (
    <div
      data-slot="bot-tasks-overview"
      data-testid="bot-tasks-overview"
      data-group-by={groupBy}
      className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", className)}
    >
      <header
        data-slot="combo-card-header"
        className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/45 px-3"
      >
        <div className="flex min-w-0 items-baseline gap-1.5">
          <h3 data-slot="active-sessions-section-heading" className="shrink-0 text-sm font-semibold text-foreground">
            Tasks
          </h3>
          {openTotalCount > 0 && (
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground/75">
              {openTotalCount}
            </span>
          )}
          {activeFilterSummary && !isBackCard && (
            <span className="min-w-0 truncate text-xs text-muted-foreground/75">
              · {activeFilterSummary}
            </span>
          )}
        </div>

        <div
          className={cn(
            "isolate flex shrink-0 items-center gap-0.5 transition-opacity duration-180 motion-reduce:transition-none",
            isBackCard && "pointer-events-none opacity-0",
          )}
        >
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tabIndex={isBackCard ? -1 : undefined}
            data-testid="tasks-filter-trigger"
            data-filtered={hasActiveFilter ? "true" : undefined}
            aria-label="Filter tasks"
            aria-expanded={filterOpen}
            tooltip="Filter"
            className={cn(
              "rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground sm:size-6",
              (filterOpen || hasActiveFilter) && "bg-accent/70 text-primary",
            )}
            onClick={() => setFilterOpen((prev) => !prev)}
          >
            <ListFilter className="size-3.5" />
          </IconButton>

          {showClose && onClose && (
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tabIndex={isBackCard ? -1 : undefined}
              data-slot="active-sessions-close"
              data-testid={tid.serverRailActiveSessionsClose}
              aria-label="Close active sessions"
              tooltip="Close"
              className="rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground sm:size-6"
              onClick={onClose}
            >
              <X className="size-3.5" />
            </IconButton>
          )}
        </div>
      </header>

      {filterOpen && !isBackCard && (
        <div
          role="dialog"
          aria-label="Filter tasks"
          data-slot="tasks-filter-menu"
          data-testid="tasks-filter-menu"
          className={styles.filterMenuPanel}
        >
          <div className="px-2 py-1 text-xs font-medium text-muted-foreground/80">
            Group by
          </div>
          <button
            type="button"
            data-testid="overview-groupby-status"
            aria-pressed={groupBy === "status"}
            onClick={() => { setGroupBy("status"); setFilterOpen(false) }}
            className={styles.filterMenuItem}
          >
            <span>By status</span>
            {groupBy === "status" && <Check isAnimated={false} className="size-3.5 text-primary" />}
          </button>
          <button
            type="button"
            data-testid="overview-groupby-bot"
            aria-pressed={groupBy === "bot"}
            onClick={() => { setGroupBy("bot"); setFilterOpen(false) }}
            className={styles.filterMenuItem}
          >
            <span>By bot</span>
            {groupBy === "bot" && <Check isAnimated={false} className="size-3.5 text-primary" />}
          </button>

          {bots.length > 1 && (
            <>
              <Separator className="my-1" />
              <div className="px-2 py-1 text-xs font-medium text-muted-foreground/80">
                Bot
              </div>
              <button
                type="button"
                data-testid="overview-bot-filter-all"
                aria-pressed={selectedBotId === null}
                onClick={() => { setSelectedBotId(null); setFilterOpen(false) }}
                className={styles.filterMenuItem}
              >
                <span>All bots</span>
                {selectedBotId === null && <Check isAnimated={false} className="size-3.5 text-primary" />}
              </button>
              {bots.map((bot) => (
                <button
                  key={bot.id}
                  type="button"
                  data-testid={`overview-bot-filter-${bot.id}`}
                  aria-pressed={selectedBotId === bot.id}
                  onClick={() => {
                    setSelectedBotId((prev) => (prev === bot.id ? null : bot.id))
                    setFilterOpen(false)
                  }}
                  className={styles.filterMenuItem}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Avatar
                      label={bot.avatar || avatarInitial(bot.name)}
                      seed={bot.id}
                      size={16}
                    />
                    <span className="truncate">{bot.name}</span>
                  </span>
                  {selectedBotId === bot.id && <Check isAnimated={false} className="size-3.5 shrink-0 text-primary" />}
                </button>
              ))}
            </>
          )}

          {needsYouCount > 0 && (
            <>
              <Separator className="my-1" />
              <button
                type="button"
                data-testid="overview-filter-needs-you"
                aria-pressed={onlyNeedsYou}
                onClick={() => { setOnlyNeedsYou((prev) => !prev); setFilterOpen(false) }}
                className={styles.filterMenuItem}
              >
                <span className="flex items-center gap-1.5">
                  <TaskStatusGlyph status="needs_you" size="sm" />
                  <span>Needs you only</span>
                </span>
                {onlyNeedsYou && <Check isAnimated={false} className="size-3.5 text-primary" />}
              </button>
            </>
          )}
        </div>
      )}

      <ScrollAreaRoot className="min-h-0 flex-1">
        <ScrollAreaViewport
          aria-label="Bot tasks"
          className={cn(
            "w-full overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4",
            !stacked && "max-h-[min(27rem,calc(100dvh-11rem))]",
          )}
        >
          <ScrollAreaContent className="flex flex-col px-2 py-2">
            {filteredTasks.length === 0 ? (
              <div
                data-slot="bot-tasks-overview-empty"
                className="flex flex-col items-center justify-center px-4 py-12 text-center"
              >
                <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                  When a bot takes something on, it shows up here.
                </p>
              </div>
            ) : groupBy === "status" ? (
              <div className="flex flex-col gap-3.5">
                {statusGroups.map((group) => {
                  if (group.tasks.length === 0) return null
                  const meta = TASK_STATUS_META[group.status]
                  const isDone = group.status === "done"
                  const expanded = isDone ? doneExpanded : true
                  const showAll = expandedGroups.has(group.status)
                  const visibleTasks = showAll ? group.tasks : group.tasks.slice(0, MAX_VISIBLE_ROWS)
                  const hiddenCount = group.tasks.length - visibleTasks.length

                  return (
                    <section
                      key={group.status}
                      data-slot="overview-status-group"
                      data-task-group={group.status}
                      aria-label={meta.label}
                      className="flex flex-col"
                    >
                      {isDone ? (
                        <button
                          type="button"
                          data-testid="overview-group-toggle-done"
                          aria-expanded={expanded}
                          onClick={() => setDoneExpanded((prev) => !prev)}
                          className={cn(
                            styles.groupToggle,
                            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                          )}
                        >
                          <ChevronRight
                            isAnimated={false}
                            aria-hidden="true"
                            data-expanded={expanded ? "true" : "false"}
                            className={cn("size-3.5 shrink-0", styles.groupChevron)}
                          />
                          <span>{meta.label}</span>
                          <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground/75">
                            {group.tasks.length}
                          </span>
                        </button>
                      ) : (
                        <div className="flex items-center justify-between px-2 pb-1 text-xs font-medium text-muted-foreground/80">
                          <span>{meta.label}</span>
                          <span className="font-mono text-xs tabular-nums text-muted-foreground/70">
                            {group.tasks.length}
                          </span>
                        </div>
                      )}

                      {expanded && (
                        <div className="flex flex-col divide-y divide-border/35">
                          {visibleTasks.map((task) => (
                            <FlatTaskRow
                              key={task.id}
                              task={task}
                              showBotAvatar={showBotAvatarInStatusView}
                              selected={selectedTaskId === task.id}
                              onSelect={() => onSelectTask(task)}
                            />
                          ))}
                          {hiddenCount > 0 && (
                            <button
                              type="button"
                              data-testid={`overview-show-more-${group.status}`}
                              onClick={() => toggleShowAll(group.status)}
                              className="px-2 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            >
                              Show {hiddenCount} more
                            </button>
                          )}
                        </div>
                      )}
                    </section>
                  )
                })}
              </div>
            ) : (
              <div className="flex flex-col gap-3.5">
                {botGroups.map((botGroup) => {
                  const isDoneOpen = botDoneExpanded.has(botGroup.botId)
                  const showAll = expandedGroups.has(`bot:${botGroup.botId}`)
                  const visibleActive = showAll ? botGroup.activeTasks : botGroup.activeTasks.slice(0, MAX_VISIBLE_ROWS)
                  const hiddenCount = botGroup.activeTasks.length - visibleActive.length

                  return (
                    <section
                      key={botGroup.botId}
                      data-slot="overview-bot-group"
                      data-bot-group={botGroup.botId}
                      aria-label={botGroup.botName}
                      className="flex flex-col"
                    >
                      <div className="flex items-center gap-2 px-2 pb-1">
                        <Avatar
                          label={botGroup.botAvatar || avatarInitial(botGroup.botName)}
                          seed={botGroup.botId}
                          size={18}
                        />
                        <span className="text-xs font-semibold text-foreground">
                          {botGroup.botName}
                        </span>
                        <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground/70">
                          {botGroup.activeTasks.length}
                        </span>
                      </div>

                      {visibleActive.length > 0 && (
                        <div className="flex flex-col divide-y divide-border/35">
                          {visibleActive.map((task) => (
                            <FlatTaskRow
                              key={task.id}
                              task={task}
                              showBotAvatar={false}
                              selected={selectedTaskId === task.id}
                              onSelect={() => onSelectTask(task)}
                            />
                          ))}
                          {hiddenCount > 0 && (
                            <button
                              type="button"
                              onClick={() => toggleShowAll(`bot:${botGroup.botId}`)}
                              className="px-2 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                            >
                              Show {hiddenCount} more
                            </button>
                          )}
                        </div>
                      )}

                      {botGroup.doneTasks.length > 0 && (
                        <div className="mt-0.5 flex flex-col">
                          <button
                            type="button"
                            data-testid={`overview-bot-done-toggle-${botGroup.botId}`}
                            aria-expanded={isDoneOpen}
                            onClick={() => toggleBotDone(botGroup.botId)}
                            className={cn(
                              styles.groupToggle,
                              "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                            )}
                          >
                            <ChevronRight
                              isAnimated={false}
                              aria-hidden="true"
                              data-expanded={isDoneOpen ? "true" : "false"}
                              className={cn("size-3.5 shrink-0", styles.groupChevron)}
                            />
                            <span>Done</span>
                            <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground/75">
                              {botGroup.doneTasks.length}
                            </span>
                          </button>

                          {isDoneOpen && (
                            <div className="flex flex-col divide-y divide-border/35">
                              {botGroup.doneTasks.map((task) => (
                                <FlatTaskRow
                                  key={task.id}
                                  task={task}
                                  showBotAvatar={false}
                                  selected={selectedTaskId === task.id}
                                  onSelect={() => onSelectTask(task)}
                                />
                              ))}
                            </div>
                          )}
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
