"use client"

import { useMemo, useState, type ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import * as m from "#paraglide/messages"
import { Activity, CircleCheck, ClipboardCheck, Pause, X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { EmptyState } from "@/components/community/empty-state"
import { InlineMarkdown } from "@/components/community/messages/markdown/inline-marks"
import { IconButton } from "@/components/ui/icon-button"
import {
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { useCommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import {
  useTrackEmptyStateShown,
  type EmptyStateVariantMap,
} from "@/hooks/community/use-empty-state-telemetry"
import { isPrimaryUnmodifiedPointerDown, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { startTaskDetailOpen } from "@/lib/community/analytics/overlay-open-spans"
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
import { usePostFrameReady } from "@/hooks/use-hydrated-client"
import { cn } from "@/lib/utils"
import styles from "./message-task-pill.module.css"
import { TaskStatusGlyph, TaskWaitingOn } from "./task-status-indicator"

const MAX_VISIBLE_ROWS = 5
const MAX_VISIBLE_BOT_AVATARS = 3

type OverviewTabKey = "needs_you" | "active" | "hold"
type OverviewTaskItem = { task: BotTask; groupKey: BotTaskOverviewGroupKey }

const OVERVIEW_TAB_ORDER: readonly OverviewTabKey[] = ["needs_you", "active", "hold"]

const GROUP_META: Record<BotTaskOverviewGroupKey, { label: () => string; fallback: () => string }> = {
  blocked_by_you: {
    label: m.community_bots_tasks_blocked_by_you,
    fallback: m.community_bots_tasks_waiting_on_you,
  },
  blocked: {
    label: m.community_bots_tasks_blocked,
    fallback: m.community_bots_tasks_blocked,
  },
  running: {
    label: m.community_bots_tasks_running,
    fallback: m.community_bots_tasks_working,
  },
  hold: {
    label: m.community_bots_tasks_hold,
    fallback: m.community_bots_tasks_hold,
  },
}

const TAB_META: Record<OverviewTabKey, { label: () => string; empty: () => string; emptyIcon: LucideIcon }> = {
  needs_you: {
    label: m.community_bots_tasks_needs_you,
    empty: m.community_bots_tasks_empty_needs_you,
    emptyIcon: CircleCheck,
  },
  active: {
    label: m.community_bots_tasks_active,
    empty: m.community_bots_tasks_empty_active,
    emptyIcon: Activity,
  },
  hold: {
    label: m.community_bots_tasks_hold,
    empty: m.community_bots_tasks_empty_hold,
    emptyIcon: Pause,
  },
}

function isOverviewTabKey(value: unknown): value is OverviewTabKey {
  return value === "needs_you" || value === "active" || value === "hold"
}

function compactTime(iso: string): string {
  return formatRelativeTime(iso).replace(/\s+ago$/u, "")
}

function botAvatarLabel(participant: BotTask["participants"][number]): string {
  return participant.botAvatar || avatarInitial(participant.botName)
}

function formatParticipatingBotsTooltip(participants: BotTask["participants"]): string | undefined {
  return participants.length > 0 ? participants.map((p) => p.botName).join(", ") : undefined
}

type FlatTaskRowProps = {
  task: BotTask
  groupKey: BotTaskOverviewGroupKey
  viewerUserId?: string | null
  serverName?: string | null
  isPreview?: boolean
  onSelect: () => void
}

function FlatTaskRow({
  task,
  groupKey,
  viewerUserId,
  serverName,
  isPreview = false,
  onSelect,
}: FlatTaskRowProps) {
  const meta = GROUP_META[groupKey]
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
  const waitingTemplate = isHold
    ? m.community_bots_tasks_held_by_target({ target: "\u0000" })
    : isBlockedByYou
      ? m.community_bots_tasks_also_waiting_on_target({ target: "\u0000" })
      : m.community_bots_tasks_waiting_on_target({ target: "\u0000" })
  const [waitingPrefixRaw = "", waitingSuffixRaw = ""] = waitingTemplate.split("\u0000")
  const waitingPrefix = waitingPrefixRaw.trim()
  const waitingSuffix = waitingSuffixRaw.trim()
  const waitingPart = waitingLabel
    ? (isHold
      ? m.community_bots_tasks_held_by_target({ target: waitingLabel })
      : isBlockedByYou
        ? m.community_bots_tasks_also_waiting_on_target({ target: waitingLabel })
        : m.community_bots_tasks_waiting_on_target({ target: waitingLabel }))
    : ""
  const notePart = cleanNote ? `${meta.label()}, ${plainNote}` : meta.fallback()
  const statusSummary = waitingPart
    ? (cleanNote ? `${plainNote}, ${waitingPart}` : waitingPart)
    : notePart
  const ariaLabel = [sender?.name, botNames, plainTitle, statusSummary, location]
    .filter(Boolean)
    .join(", ")
  const visibleBots = task.participants.slice(0, MAX_VISIBLE_BOT_AVATARS)
  const extraBots = task.participants.length - visibleBots.length

  return (
    <button
      type="button"
      data-slot="overview-task-row"
      data-testid={`overview-task-row-${task.id}`}
      data-task-status={task.status}
      data-blocked-by-you={isBlockedByYou ? "true" : undefined}
      aria-label={ariaLabel}
      title={rowTooltip}
      onPointerDown={(event) => {
        if (!isPreview && isPrimaryUnmodifiedPointerDown(event)) {
          startTaskDetailOpen(task.messageId, { surface: "tasks_card", pointerDown: true })
        }
      }}
      onClick={() => {
        if (!isPreview) startTaskDetailOpen(task.messageId, { surface: "tasks_card" })
        onSelect()
      }}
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
          <span className={styles.overviewRowKickerMain}>
            <span data-slot="overview-task-location" className={styles.overviewRowLocation}>
              {location}
            </span>
            {visibleBots.length > 0 && (
              <span
                data-slot="overview-task-bots"
                title={botsTooltip}
                aria-hidden="true"
                className={styles.overviewRowBots}
              >
                {visibleBots.map((p) => (
                  <span key={p.botId} className={styles.overviewRowBotItem}>
                    <Avatar label={botAvatarLabel(p)} seed={p.botId} size={14} />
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
          className={styles.overviewRowProgress}
        >
          <span className={styles.overviewRowProgressGlyph}>
            <TaskStatusGlyph
              status={task.status}
              size="sm"
              className={task.status === "blocked" && !isBlockedByYou ? "opacity-80" : undefined}
            />
          </span>
          {cleanNote ? <InlineMarkdown text={cleanNote} /> : meta.fallback()}
        </span>

        {Boolean(waitingLabel) && (
          <span data-slot="overview-task-actors" className={styles.overviewRowActors}>
            <TaskWaitingOn
              blockers={waitingBlockers}
              prefix={waitingPrefix}
              suffix={waitingSuffix || undefined}
              dataSlot={isHold ? "overview-task-held-by" : "overview-task-waiting-on"}
              avatarSize={13}
              className={styles.overviewRowWaiting}
              nameClassName="text-foreground/90"
            />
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
  useFinishAnalyticsTimerOnPaint("tasks_overview.open", !isPreview, undefined, {
    chunkReady: !isPreview,
  })
  const contextViewerId = useOptionalCurrentUserId()
  const resolvedViewerId = viewerUserId !== undefined ? viewerUserId : contextViewerId
  const [selectedTab, setSelectedTab] = useState<OverviewTabKey>("needs_you")
  const [expandedTabs, setExpandedTabs] = useState<ReadonlySet<OverviewTabKey>>(() => new Set())
  const indicatorReady = usePostFrameReady()
  const serversById = useCanonicalServersById()
  const serverNameFor = (task: BotTask) =>
    (task.serverId ? serversById.get(task.serverId)?.name : undefined)
    ?? task.serverName
    ?? undefined

  const buckets = useMemo<Record<OverviewTabKey, OverviewTaskItem[]>>(() => {
    const grouped = new Map<BotTaskOverviewGroupKey, BotTask[]>()
    for (const g of groupTasksByPriority(tasks, resolvedViewerId)) grouped.set(g.key, g.tasks)
    const toItems = (groupKey: BotTaskOverviewGroupKey): OverviewTaskItem[] =>
      (grouped.get(groupKey) ?? []).map((task) => ({ task, groupKey }))
    return {
      needs_you: toItems("blocked_by_you"),
      active: [...toItems("blocked"), ...toItems("running")],
      hold: toItems("hold"),
    }
  }, [tasks, resolvedViewerId])

  const openCount = buckets.needs_you.length + buckets.active.length + buckets.hold.length
  if (openCount === 0 && selectedTab !== "needs_you") {
    setSelectedTab("needs_you")
  }
  const activeTab: OverviewTabKey = openCount > 0 ? selectedTab : "needs_you"
  const tasksEmptyVariant: EmptyStateVariantMap["tasks"] | null =
    openCount === 0
      ? "all_empty"
      : buckets[activeTab].length === 0
        ? (`tab_${activeTab}` as const)
        : null
  useTrackEmptyStateShown("tasks", tasksEmptyVariant, !isPreview && tasksEmptyVariant !== null)

  const handleTabChange = (nextValue: unknown) => {
    if (!isOverviewTabKey(nextValue) || nextValue === activeTab) return
    setSelectedTab(nextValue)
    if (!isPreview) {
      trackAnalyticsEvent({
        kind: "feature",
        name: "tasks_overview.switch_tab",
        surface: "tasks_card",
        target: nextValue,
      })
    }
  }

  const renderTaskList = (tabKey: OverviewTabKey) => {
    const items = buckets[tabKey]
    if (items.length === 0) {
      return (
        <div
          data-slot="bot-tasks-overview-tab-empty"
          className="flex flex-1 flex-col"
        >
          <EmptyState compact icon={TAB_META[tabKey].emptyIcon} label={TAB_META[tabKey].empty()} />
        </div>
      )
    }
    const visible = expandedTabs.has(tabKey) ? items : items.slice(0, MAX_VISIBLE_ROWS)
    const hidden = items.length - visible.length
    return (
      <div className={styles.overviewList}>
        {visible.map(({ task, groupKey }) => (
          <FlatTaskRow
            key={`${groupKey}:${task.id}`}
            task={task}
            groupKey={groupKey}
            viewerUserId={resolvedViewerId}
            serverName={serverNameFor(task)}
            isPreview={isPreview}
            onSelect={() => {
              if (!isPreview) {
                trackAnalyticsEvent({
                  kind: "interaction",
                  name: "tasks_overview.open_task",
                  surface: "tasks_card",
                  target: groupKey,
                })
              }
              onSelectTask(task)
            }}
          />
        ))}
        {hidden > 0 && (
          <button
            type="button"
            data-testid={`overview-show-more-${tabKey}`}
            onClick={() => setExpandedTabs((prev) => new Set(prev).add(tabKey))}
            className={cn(
              "min-h-11 rounded-lg px-2 py-2 text-left text-xs font-medium",
              "text-muted-foreground transition-colors",
              "hover:bg-sidebar-accent hover:text-foreground",
              "focus-visible:ring-2 focus-visible:ring-ring",
              "focus-visible:outline-none sm:min-h-7 sm:py-1",
            )}
          >
            {m.community_bots_tasks_show_more({ count: hidden })}
          </button>
        )}
      </div>
    )
  }

  const renderScrollBody = (content: ReactNode) => (
    <ScrollAreaRoot className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ScrollAreaViewport
        data-slot="bot-tasks-overview-scroll"
        aria-label={m.community_bots_tasks_scroll_aria()}
        className={cn(
          "min-h-0 flex-1 w-full touch-pan-y",
          "overflow-x-hidden overflow-y-auto overscroll-y-contain",
          "rounded-b-2xl scroll-fade-y scroll-fade-4",
        )}
      >
        <ScrollAreaContent className="flex min-h-full flex-col px-3 pt-1 pb-3">{content}</ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar />
    </ScrollAreaRoot>
  )

  return (
    <div
      data-slot="bot-tasks-overview"
      data-testid="bot-tasks-overview"
      className={cn(
        styles.overviewRoot,
        styles.overviewFixedHeight,
        "relative flex min-h-0 min-w-0 flex-col overflow-hidden",
        className,
      )}
    >
      <header data-slot="bot-tasks-overview-header" className={styles.overviewHeader}>
        <h3
          data-slot="bot-tasks-overview-heading"
          className="min-w-0 shrink-0 font-brand text-xl leading-none font-bold tracking-tight text-foreground"
        >
          {m.community_bots_tasks_title()}
        </h3>
        {showClose && onClose && (
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-slot="bot-tasks-overview-close"
            data-testid={RAIL_DOCK_TID.tasksClose}
            aria-label={m.community_bots_tasks_close_aria()}
            tooltip={m.community_bots_tasks_close_tooltip()}
            className="relative isolate size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground sm:size-6"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onClose}
          >
            <X className="size-3.5" />
          </IconButton>
        )}
      </header>

      {openCount === 0 ? (
        <div
          data-slot="bot-tasks-overview-empty"
          className="flex min-h-0 flex-1 flex-col px-3 pt-1 pb-3"
        >
          <EmptyState compact icon={ClipboardCheck} label={m.community_bots_tasks_empty()} />
        </div>
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={handleTabChange}
          className="flex min-h-0 flex-1 flex-col gap-0"
        >
          <div className={styles.overviewSwitchWrap}>
            <TabsList
              size="sm"
              scrollable
              deferIndicator={!indicatorReady}
              data-testid="overview-status-tabs"
              aria-label={m.community_bots_tasks_tabs_aria()}
            >
              {OVERVIEW_TAB_ORDER.map((tabKey) => {
                const count = buckets[tabKey].length
                const isUrgent = tabKey === "needs_you" && count > 0
                return (
                  <TabsTrigger
                    key={tabKey}
                    value={tabKey}
                    data-testid={`overview-tab-${tabKey}`}
                  >
                    {isUrgent && <span aria-hidden="true" className={styles.overviewSwitchDot} />}
                    <span data-slot="overview-switch-label" className="inline-flex items-baseline gap-1">
                      <span>{TAB_META[tabKey].label()}</span>
                      <span
                        className={cn(
                          styles.overviewSwitchCount,
                          count === 0 && styles.overviewSwitchCountZero,
                          isUrgent && styles.overviewSwitchCountUrgent,
                        )}
                      >
                        {count}
                      </span>
                    </span>
                  </TabsTrigger>
                )
              })}
            </TabsList>
          </div>
          {renderScrollBody(
            <TabsContent
              value={activeTab}
              data-testid={`overview-tab-panel-${activeTab}`}
              className="flex flex-1 flex-col outline-none"
            >
              {renderTaskList(activeTab)}
            </TabsContent>,
          )}
        </Tabs>
      )}
    </div>
  )
}
