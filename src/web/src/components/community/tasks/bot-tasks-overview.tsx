"use client"

import { Fragment, useMemo, useState } from "react"
import { X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { InlineMarkdown } from "@/components/community/messages/markdown/inline-marks"
import { Badge } from "@/components/ui/badge"
import { IconButton } from "@/components/ui/icon-button"
import {
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useCanonicalServersById } from "@/lib/community-db/projections"
import { formatRelativeTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import {
  formatTaskBlockerLabel,
  formatTaskBotLabel,
  formatTaskLocationLabel,
  formatTaskPreviewText,
  formatTaskTitle,
  groupTasksByBot,
  groupTasksByStatus,
  type BotTask,
  type TaskOverviewGroupBy,
} from "@/lib/community/models/bot-task"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { BlockerAvatarStack, BotAvatarStack, TASK_STATUS_META, TaskStatusGlyph } from "./task-status-indicator"

const MAX_VISIBLE_ROWS = 5

function compactTime(iso: string): string {
  return formatRelativeTime(iso).replace(" ago", "")
}

type FlatTaskRowProps = {
  task: BotTask
  serverName?: string | null
  testIdSuffix?: string
  showBotMeta: boolean
  titleParticipantNames?: readonly string[]
  onSelect: () => void
}

function FlatTaskRow({
  task,
  serverName,
  testIdSuffix,
  showBotMeta,
  titleParticipantNames,
  onSelect,
}: FlatTaskRowProps) {
  const isBlocked = task.status === "blocked"
  const cleanTitle = useMemo(
    () => formatTaskTitle(task, titleParticipantNames),
    [task, titleParticipantNames],
  )
  const cleanNote = useMemo(
    () => (task.latestNote?.trim() ? formatTaskPreviewText(task.latestNote) : null),
    [task.latestNote],
  )
  const location = useMemo(() => formatTaskLocationLabel(task, serverName), [serverName, task])
  const botNames = showBotMeta ? formatTaskBotLabel(task.participants) || null : null
  const blockerLabel = isBlocked ? formatTaskBlockerLabel(task.blockedBy) : ""

  return (
    <button
      type="button"
      data-slot="overview-task-row"
      data-testid={
        testIdSuffix
          ? `overview-task-row-${task.id}-${testIdSuffix}`
          : `overview-task-row-${task.id}`
      }
      data-task-status={task.status}
      onClick={onSelect}
      className={cn(
        "flex min-h-11 w-full min-w-0 cursor-pointer flex-col rounded-xl px-3 py-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        isBlocked
          ? "bg-warning/10 hover:bg-warning/15 active:bg-warning/20 dark:bg-warning/12 dark:hover:bg-warning/18 dark:active:bg-warning/22"
          : "hover:bg-accent/55 active:bg-accent/80",
      )}
    >
      <div className="flex w-full min-w-0 items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {botNames && (
            <>
              <BotAvatarStack participants={task.participants} size={18} />
              <span className="max-w-24 min-w-0 shrink truncate font-medium text-foreground/85 sm:max-w-32">
                {botNames}
              </span>
              <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">·</span>
            </>
          )}
          <span className="min-w-0 truncate text-muted-foreground" title={location}>
            {location}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isBlocked ? (
            <Badge
              variant="ghost"
              data-slot="overview-task-blocked-badge"
              className="h-5 gap-1.5 bg-warning/15 px-2 text-xs font-medium text-warning hover:bg-warning/15 dark:bg-warning/20 dark:hover:bg-warning/20"
            >
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />
              <span>Blocked</span>
            </Badge>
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

      <div className="mt-2 line-clamp-2 w-full min-w-0 wrap-anywhere text-sm font-semibold leading-snug text-foreground">
        <InlineMarkdown text={cleanTitle} />
      </div>

      <p
        className={cn(
          "mt-1 line-clamp-2 w-full min-w-0 wrap-anywhere text-xs leading-relaxed",
          isBlocked
            ? "text-foreground/80"
            : cleanNote
              ? "text-muted-foreground"
              : "italic text-muted-foreground/70",
        )}
      >
        {cleanNote ? <InlineMarkdown text={cleanNote} /> : "Working…"}
      </p>

      {isBlocked && blockerLabel && task.blockedBy && (
        <div data-slot="overview-task-waiting-on" className="mt-2 flex w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0">Waiting on</span>
          <BlockerAvatarStack blockers={task.blockedBy} size={14} max={2} />
          <span className="min-w-0 truncate font-medium text-foreground/85">{blockerLabel}</span>
        </div>
      )}
    </button>
  )
}

type TaskRowsListProps = {
  tasks: readonly BotTask[]
  serverNameFor: (task: BotTask) => string | undefined
  participantNamesFor?: (task: BotTask) => readonly string[] | undefined
  groupKey: string
  testIdSuffix?: string
  expanded: boolean
  showBotMeta: boolean
  onToggleShowAll: (key: string) => void
  onSelectTask: (task: BotTask) => void
}

function TaskRowsList({
  tasks,
  serverNameFor,
  participantNamesFor,
  groupKey,
  testIdSuffix,
  expanded,
  showBotMeta,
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
            serverName={serverNameFor(t)}
            titleParticipantNames={participantNamesFor?.(t)}
            testIdSuffix={testIdSuffix}
            showBotMeta={showBotMeta}
            onSelect={() => onSelectTask(t)}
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
  showClose?: boolean
  onClose?: () => void
  hideActions?: boolean
  stacked?: boolean
  className?: string
}

export function BotTasksOverview({
  tasks,
  onSelectTask,
  showClose = false,
  onClose,
  hideActions = false,
  stacked = false,
  className,
}: BotTasksOverviewProps) {
  const [groupBy, setGroupBy] = useState<TaskOverviewGroupBy>("status")
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const serversById = useCanonicalServersById()
  const serverNameFor = (task: BotTask) =>
    (task.serverId ? serversById.get(task.serverId)?.name : undefined)
    ?? task.serverName
    ?? undefined
  const activeTasks = useMemo(() => tasks.filter((t) => t.status !== "done"), [tasks])
  const participantNamesById = useMemo(
    () => new Map(activeTasks.map((t) => [t.id, t.participants.map((p) => p.botName)])),
    [activeTasks],
  )
  const hasBlocked = useMemo(
    () => activeTasks.some((t) => t.status === "blocked"),
    [activeTasks],
  )
  const nonEmptyStatusGroups = useMemo(
    () =>
      groupBy === "status"
        ? groupTasksByStatus(activeTasks).filter((g) => g.tasks.length > 0)
        : [],
    [activeTasks, groupBy],
  )
  const botGroups = useMemo(
    () => (groupBy === "bot" ? groupTasksByBot(activeTasks) : []),
    [activeTasks, groupBy],
  )

  const toggleGroupExpanded = (key: string) =>
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  return (
    <div
      data-slot="bot-tasks-overview"
      data-testid="bot-tasks-overview"
      data-group-by={groupBy}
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
        <div
          className={cn(
            "isolate flex shrink-0 items-center gap-2 transition-opacity duration-180 motion-reduce:transition-none",
            hideActions && "pointer-events-none opacity-0",
          )}
        >
          {activeTasks.length > 0 && (
            <Tabs
              value={groupBy}
              onValueChange={(v) => {
                if (v === "status" || v === "bot") setGroupBy(v)
              }}
            >
              <TabsList
                data-slot="tasks-groupby-tabs"
                className="relative p-0.5 group-data-horizontal/tabs:h-7 max-sm:overflow-visible"
              >
                {(["status", "bot"] as const).map((tab) => (
                  <TabsTrigger
                    key={tab}
                    value={tab}
                    data-testid={`overview-groupby-${tab}`}
                    className="relative px-2 py-0.5 text-xs max-sm:before:absolute max-sm:before:inset-x-0 max-sm:before:-inset-y-2 max-sm:before:content-['']"
                  >
                    {tab === "status" ? "Status" : "Bot"}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}
          {showClose && onClose && (
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              data-slot="active-sessions-close"
              data-testid={tid.serverRailActiveSessionsClose}
              aria-label="Close tasks"
              tooltip="Close"
              className="relative size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground max-sm:after:-inset-2"
              onClick={onClose}
            >
              <X className="size-3.5" />
            </IconButton>
          )}
        </div>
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
            ) : groupBy === "status" ? (
              <div className="flex flex-col">
                {nonEmptyStatusGroups.map((group, index) => {
                  const meta = TASK_STATUS_META[group.status]
                  return (
                    <section
                      key={group.status}
                      data-slot="overview-status-group"
                      data-task-group={group.status}
                      aria-label={meta.label}
                      className="flex flex-col"
                    >
                      {hasBlocked && (
                        <div
                          className={cn(
                            "mb-2 flex items-center justify-between px-3 text-xs font-medium text-muted-foreground",
                            index === 0 ? "mt-1" : "mt-4",
                          )}
                        >
                          <span>{meta.label}</span>
                          <span className="font-mono text-xs tabular-nums text-muted-foreground/80">
                            {group.tasks.length}
                          </span>
                        </div>
                      )}
                      <TaskRowsList
                        tasks={group.tasks}
                        serverNameFor={serverNameFor}
                        groupKey={group.status}
                        expanded={expandedGroups.has(group.status)}
                        showBotMeta
                        onToggleShowAll={toggleGroupExpanded}
                        onSelectTask={onSelectTask}
                      />
                    </section>
                  )
                })}
              </div>
            ) : (
              <div className="flex flex-col">
                {botGroups.map((bg, index) => (
                  <section
                    key={bg.botId}
                    data-slot="overview-bot-group"
                    data-bot-group={bg.botId}
                    aria-label={bg.botName}
                    className="flex flex-col"
                  >
                    <div
                      className={cn(
                        "mb-2 flex items-center gap-2 px-3",
                        index === 0 ? "mt-1" : "mt-4",
                      )}
                    >
                      <Avatar
                        label={bg.botAvatar || avatarInitial(bg.botName)}
                        seed={bg.botId}
                        size={20}
                      />
                      <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                        {bg.botName}
                      </span>
                      <span className="ml-auto shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                        {bg.activeTasks.length}
                      </span>
                    </div>
                    <TaskRowsList
                      tasks={bg.activeTasks}
                      serverNameFor={serverNameFor}
                      participantNamesFor={(t) => participantNamesById.get(t.id)}
                      groupKey={`bot:${bg.botId}`}
                      testIdSuffix={bg.botId}
                      expanded={expandedGroups.has(`bot:${bg.botId}`)}
                      showBotMeta={false}
                      onToggleShowAll={toggleGroupExpanded}
                      onSelectTask={onSelectTask}
                    />
                  </section>
                ))}
              </div>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollAreaRoot>
    </div>
  )
}
