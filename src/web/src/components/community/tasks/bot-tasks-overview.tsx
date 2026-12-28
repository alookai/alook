"use client"

import { useId, useMemo, useState } from "react"
import { ChevronRight, X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { InlineMarkdown } from "@/components/community/messages/markdown/inline-marks"
import { IconButton } from "@/components/ui/icon-button"
import {
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "@/components/ui/scroll-area"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { useCommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useCanonicalServersById } from "@/lib/community-db/projections"
import { formatRelativeTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import {
  formatTaskBlockerLabel,
  formatTaskBotLabel,
  formatTaskLocationLabel,
  formatTaskPlainText,
  formatTaskPreviewText,
  formatTaskTitle,
  groupTasksByPriority,
  type BotTask,
  type BotTaskOverviewGroupKey,
} from "@/lib/community/models/bot-task"
import { RAIL_DOCK_TID } from "@/lib/community/rail/rail-dock-preference"
import { cn } from "@/lib/utils"
import styles from "./message-task-pill.module.css"
import { TaskStatusGlyph, TaskWaitingOn } from "./task-status-indicator"

const MAX_VISIBLE_ROWS = 5
const MAX_VISIBLE_BOT_AVATARS = 3

const OVERVIEW_GROUPS: Record<BotTaskOverviewGroupKey, { label: string; fallback: string }> = {
  blocked_by_you: { label: "Blocked by you", fallback: "Waiting on you" },
  blocked: { label: "Blocked", fallback: "Blocked" },
  running: { label: "Running", fallback: "Working…" },
  hold: { label: "On hold", fallback: "On hold" },
}

function compactTime(iso: string): string {
  return formatRelativeTime(iso).replace(/\s+ago$/u, "")
}

function botAvatarLabel(participant: BotTask["participants"][number]): string {
  return participant.botAvatar || avatarInitial(participant.botName)
}

function formatParticipatingBotsTooltip(participants: BotTask["participants"]): string | undefined {
  if (participants.length === 0) return undefined
  return participants.map((p) => p.botName).join(", ")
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
  const meta = OVERVIEW_GROUPS[groupKey]
  const isBlockedByYou = groupKey === "blocked_by_you"
  const isHold = task.status === "hold"
  const primaryBot = task.participants[0]
  const sender = task.author
  const cleanTitle = formatTaskTitle(task)
  const plainTitle = formatTaskPlainText(cleanTitle)
  const cleanNote = formatTaskPreviewText(task.latestNote)
  const plainNote = formatTaskPlainText(cleanNote)
  const location = formatTaskLocationLabel(task, serverName)
  const botNames = formatTaskBotLabel(task.participants)
  const botsTooltip = formatParticipatingBotsTooltip(task.participants)
  const rowTooltip = [sender?.name, plainTitle, botNames, location, plainNote]
    .filter(Boolean)
    .join(" · ")
  const waitingBlockers = isHold
    ? task.holdBy
    : task.status === "blocked"
      ? (isBlockedByYou ? task.blockedBy?.filter((b) => b.id !== viewerUserId) : task.blockedBy)
      : undefined
  const waitingLabel = formatTaskBlockerLabel(waitingBlockers)
  const waitingPrefix = isHold ? "Held by" : isBlockedByYou ? "Also waiting on" : "Waiting on"
  const waitingPart = waitingLabel ? `${waitingPrefix} ${waitingLabel}` : ""
  const notePart = cleanNote ? `${meta.label}, ${plainNote}` : meta.fallback
  const statusSummary = waitingPart
    ? (cleanNote ? `${plainNote}, ${waitingPart}` : waitingPart)
    : notePart
  const ariaLabel = [sender?.name, botNames, plainTitle, statusSummary, location]
    .filter(Boolean)
    .join(", ")
  const visibleBots = task.participants.slice(0, MAX_VISIBLE_BOT_AVATARS)
  const extraBots = task.participants.length - visibleBots.length
  const showActorsBar = Boolean(waitingLabel || visibleBots.length > 0)

  return (
    <button
      type="button"
      data-slot="overview-task-row"
      data-testid={`overview-task-row-${task.id}`}
      data-task-status={task.status}
      data-blocked-by-you={isBlockedByYou ? "true" : undefined}
      aria-label={ariaLabel}
      title={rowTooltip}
      onClick={onSelect}
      className={styles.overviewRow}
    >
      <span
        data-slot="overview-task-avatar"
        data-fallback={!sender && !primaryBot ? "true" : undefined}
        aria-hidden="true"
        className={styles.overviewRowAvatar}
      >
        {sender ? (
          <Avatar label={sender.avatar || avatarInitial(sender.name)} seed={sender.id} size={32} />
        ) : primaryBot ? (
          <Avatar label={botAvatarLabel(primaryBot)} seed={primaryBot.botId} size={32} />
        ) : (
          <TaskStatusGlyph status={task.status} size="md" />
        )}
      </span>

      <span className={styles.overviewRowBody}>
        <span className={styles.overviewRowKicker}>
          <span data-slot="overview-task-location" className={styles.overviewRowLocation}>
            {location}
          </span>
          <time
            dateTime={task.updatedAt}
            className={styles.overviewRowTime}
            suppressHydrationWarning
          >
            {compactTime(task.updatedAt)}
          </time>
        </span>

        <span data-slot="overview-task-title" className={styles.overviewRowTitle}>
          <InlineMarkdown text={cleanTitle} />
        </span>

        <span
          data-slot="overview-task-progress"
          data-fallback={!cleanNote ? "true" : undefined}
          className={cn(
            styles.overviewRowProgress,
            isBlockedByYou ? "text-foreground/85" : "text-muted-foreground",
          )}
        >
          <span className={styles.overviewRowProgressGlyph}>
            <TaskStatusGlyph
              status={task.status}
              size="sm"
              className={task.status === "blocked" && !isBlockedByYou ? "opacity-80" : undefined}
            />
          </span>
          {cleanNote ? <InlineMarkdown text={cleanNote} /> : meta.fallback}
        </span>

        {showActorsBar && (
          <span data-slot="overview-task-actors" className={styles.overviewRowActors}>
            {waitingLabel && (
              <TaskWaitingOn
                blockers={waitingBlockers}
                prefix={waitingPrefix}
                dataSlot={isHold ? "overview-task-held-by" : "overview-task-waiting-on"}
                avatarSize={13}
                className={styles.overviewRowWaiting}
                nameClassName="text-foreground/80"
              />
            )}

            {visibleBots.length > 0 && (
              <span
                data-slot="overview-task-bots"
                title={botsTooltip}
                aria-hidden="true"
                className={styles.overviewRowBots}
              >
                {visibleBots.map((p) => (
                  <span key={p.botId} className={styles.overviewRowBotItem}>
                    <Avatar label={botAvatarLabel(p)} seed={p.botId} size={16} />
                  </span>
                ))}
                {extraBots > 0 && (
                  <span data-slot="overview-task-bots-extra" className={styles.overviewRowBotExtra}>
                    +{extraBots}
                  </span>
                )}
              </span>
            )}
          </span>
        )}
      </span>
    </button>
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
  useFinishAnalyticsTimerOnPaint("tasks_overview.open", !isPreview)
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
  const nonEmptyGroups = useMemo(
    () => groupTasksByPriority(tasks, resolvedViewerId).filter((g) => g.tasks.length > 0),
    [tasks, resolvedViewerId],
  )
  const showSectionHeaders = nonEmptyGroups.some((g) => g.key !== "running")
  const hasActiveNonHold = nonEmptyGroups.some((g) => g.key !== "hold")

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
        className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-dashed border-border/60 px-3"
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
            className="relative isolate size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground sm:size-6"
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
          <ScrollAreaContent className="flex flex-col gap-1 p-1.5">
            {nonEmptyGroups.length === 0 ? (
              <div
                data-slot="bot-tasks-overview-empty"
                className="flex flex-col items-center justify-center px-4 py-12 text-center"
              >
                <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                  When a bot takes something on, it shows up here.
                </p>
              </div>
            ) : (
              nonEmptyGroups.map((group) => {
                const meta = OVERVIEW_GROUPS[group.key]
                const defaultExpanded = group.key === "hold" ? !hasActiveNonHold : true
                const isGroupExpanded = showSectionHeaders
                  ? (toggledGroups[group.key] ?? defaultExpanded)
                  : true
                const listId = `${groupListIdPrefix}-${group.key}`
                const visible = expandedGroups.has(group.key)
                  ? group.tasks
                  : group.tasks.slice(0, MAX_VISIBLE_ROWS)
                const hidden = group.tasks.length - visible.length
                return (
                  <section
                    key={group.key}
                    data-slot="overview-status-group"
                    data-task-group={group.key}
                    aria-label={meta.label}
                    className="flex flex-col gap-0.5"
                  >
                    {showSectionHeaders && (
                      <button
                        type="button"
                        data-slot="overview-group-toggle"
                        data-testid={`overview-group-toggle-${group.key}`}
                        aria-expanded={isGroupExpanded}
                        aria-controls={isGroupExpanded ? listId : undefined}
                        onClick={() => toggleGroupVisibility(group.key, isGroupExpanded)}
                        className={styles.overviewGroupToggle}
                      >
                        <span className={styles.overviewGroupToggleBar}>
                          <span aria-hidden="true" className={styles.overviewStatusDot} />
                          <span
                            data-slot="overview-group-heading"
                            className={styles.overviewGroupTitle}
                          >
                            {meta.label}
                          </span>
                          <span className={styles.overviewGroupCount}>{group.tasks.length}</span>
                          <ChevronRight aria-hidden="true" className={styles.overviewGroupChevron} />
                        </span>
                      </button>
                    )}
                    {isGroupExpanded && (
                      <div
                        id={showSectionHeaders ? listId : undefined}
                        className={styles.overviewGroupRows}
                      >
                        {visible.map((t) => (
                          <FlatTaskRow
                            key={`${group.key}:${t.id}`}
                            task={t}
                            groupKey={group.key}
                            viewerUserId={resolvedViewerId}
                            serverName={serverNameFor(t)}
                            onSelect={() => {
                              if (!isPreview) {
                                trackAnalyticsEvent({
                                  kind: "interaction",
                                  name: "tasks_overview.open_task",
                                  surface: "tasks_card",
                                  target: group.key,
                                })
                              }
                              onSelectTask(t)
                            }}
                          />
                        ))}
                        {hidden > 0 && (
                          <button
                            type="button"
                            data-testid={`overview-show-more-${group.key}`}
                            onClick={() =>
                              setExpandedGroups((prev) => new Set(prev).add(group.key))
                            }
                            className={cn(
                              "min-h-11 rounded-lg px-2 py-2 text-left text-xs font-medium",
                              "text-muted-foreground transition-colors",
                              "hover:bg-sidebar-accent hover:text-foreground",
                              "focus-visible:ring-2 focus-visible:ring-ring",
                              "focus-visible:outline-none sm:min-h-7 sm:py-1",
                            )}
                          >
                            Show {hidden} more
                          </button>
                        )}
                      </div>
                    )}
                  </section>
                )
              })
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollAreaRoot>
    </div>
  )
}
