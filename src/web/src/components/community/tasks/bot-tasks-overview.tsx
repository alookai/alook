"use client"

import { useMemo, useRef, useState, type ReactNode } from "react"
import { Check, ListFilter, X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { ChannelPill } from "@/components/community/messages/markdown/inline-marks"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { useEscapeKey } from "@/hooks/community/use-bot-tasks"
import { useOutsideDismiss } from "@/hooks/use-outside-dismiss"
import { useCanonicalServersById } from "@/lib/community-db/projections"
import { formatRelativeTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import { groupTasksByBot, groupTasksByStatus, taskChannelPillMeta, type BotTask, type TaskOverviewGroupBy } from "@/lib/community/models/bot-task"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { BotAvatarStack, TASK_STATUS_META, TaskStatusGlyph } from "./task-status-indicator"

const MAX_VISIBLE_ROWS = 5
const FILTER_ITEM_CLS = "flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/65 active:scale-[0.98] sm:min-h-7"

const compactTime = (iso: string) => formatRelativeTime(iso).replace(" ago", "")

function formatBotNames(task: BotTask): string | null {
  const first = task.participants[0]
  if (!first) return null
  return task.participants.length > 1 ? `${first.botName} +${task.participants.length - 1}` : first.botName
}

function FilterMenuItem({ testId, active, onClick, children }: { testId: string; active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" data-testid={testId} aria-pressed={active} onClick={onClick} className={FILTER_ITEM_CLS}>
      {children}
      {active && <Check isAnimated={false} className="size-3.5 shrink-0 text-primary" />}
    </button>
  )
}

function FlatTaskRow({
  task, serverName, testIdSuffix, showBotMeta, onSelect,
}: {
  task: BotTask; serverName?: string | null; testIdSuffix?: string; showBotMeta: boolean; onSelect: () => void
}) {
  const isBlocked = task.status === "blocked"
  const note = task.latestNote?.trim() || null
  const pill = taskChannelPillMeta(task, serverName)
  const botNames = showBotMeta ? formatBotNames(task) : null
  const testId = testIdSuffix ? `overview-task-row-${task.id}-${testIdSuffix}` : `overview-task-row-${task.id}`
  return (
    <button
      type="button" data-slot="overview-task-row" data-testid={testId} data-task-status={task.status} onClick={onSelect}
      className="flex min-h-11 w-full min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg px-2.5 py-2.5 text-left transition-colors hover:bg-muted/45 active:translate-y-px focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <div className="flex w-full min-w-0 items-start gap-1.5">
        <span aria-hidden="true" className="mt-0.75 inline-flex shrink-0 items-center"><TaskStatusGlyph status={task.status} size="sm" /></span>
        <span className="line-clamp-2 min-w-0 flex-1 text-sm font-medium leading-snug text-foreground">{task.title}</span>
        <time dateTime={task.updatedAt} className="mt-0.5 shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground/75" suppressHydrationWarning>{compactTime(task.updatedAt)}</time>
      </div>
      <p className={cn("line-clamp-2 w-full min-w-0 text-xs leading-relaxed", isBlocked ? "text-foreground/85" : note ? "text-muted-foreground" : "italic text-muted-foreground/70")}>
        {note ?? "Working…"}
      </p>
      <div className="flex w-full min-w-0 items-center justify-between gap-2 pt-0.5 text-xs">
        <div className="flex min-w-0 flex-1 items-center overflow-hidden">
          <ChannelPill serverPrefix={pill.serverPrefix} showIcon={pill.showIcon} icon={pill.icon}>{pill.label}</ChannelPill>
        </div>
        {botNames && (
          <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-muted-foreground">
            <BotAvatarStack participants={task.participants} size={15} />
            <span>{botNames}</span>
          </span>
        )}
      </div>
    </button>
  )
}

function TaskRowsList({ tasks, serverNameFor, groupKey, testIdSuffix, expanded, showBotMeta, onToggleShowAll, onSelectTask }: {
  tasks: readonly BotTask[]; serverNameFor: (task: BotTask) => string | undefined; groupKey: string; testIdSuffix?: string; expanded: boolean; showBotMeta: boolean
  onToggleShowAll?: (key: string) => void; onSelectTask: (task: BotTask) => void
}) {
  const visible = expanded ? tasks : tasks.slice(0, MAX_VISIBLE_ROWS)
  const hidden = tasks.length - visible.length
  return (
    <div className="flex flex-col divide-y divide-border/35">
      {visible.map((t) => <FlatTaskRow key={`${groupKey}:${t.id}`} task={t} serverName={serverNameFor(t)} testIdSuffix={testIdSuffix} showBotMeta={showBotMeta} onSelect={() => onSelectTask(t)} />)}
      {hidden > 0 && onToggleShowAll && (
        <button type="button" data-testid={`overview-show-more-${groupKey}`} onClick={() => onToggleShowAll(groupKey)} className="min-h-11 px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7">
          Show {hidden} more
        </button>
      )}
    </div>
  )
}

export function BotTasksOverview({
  tasks, onSelectTask, showClose = false, onClose, hideActions = false, stacked = false, className,
}: {
  tasks: readonly BotTask[]; onSelectTask: (task: BotTask) => void
  showClose?: boolean; onClose?: () => void; hideActions?: boolean; stacked?: boolean; className?: string
}) {
  const [groupBy, setGroupBy] = useState<TaskOverviewGroupBy>("status")
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null)
  const [onlyBlocked, setOnlyBlocked] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useOutsideDismiss(
    filterOpen,
    () => setFilterOpen(false),
    (target) => Boolean(target instanceof Node && (menuRef.current?.contains(target) || triggerRef.current?.contains(target))),
  )
  useEscapeKey(filterOpen, () => { setFilterOpen(false); triggerRef.current?.focus() })

  const serversById = useCanonicalServersById()
  const serverNameFor = (task: BotTask) => (task.serverId ? serversById.get(task.serverId)?.name : undefined) ?? task.serverName ?? undefined
  const activeTasks = useMemo(() => tasks.filter((t) => t.status !== "done"), [tasks])

  const bots = useMemo(() => {
    const map = new Map<string, { id: string; name: string; avatar?: string; activeCount: number }>()
    for (const task of activeTasks) {
      for (const p of task.participants) {
        if (p.status === "done") continue
        const entry = map.get(p.botId) ?? { id: p.botId, name: p.botName, avatar: p.botAvatar, activeCount: 0 }
        entry.activeCount += 1
        map.set(p.botId, entry)
      }
    }
    return [...map.values()].sort((a, b) => b.activeCount - a.activeCount || a.name.localeCompare(b.name))
  }, [activeTasks])

  // Auto-release stale filters when WS updates remove the filtered bot or resolve all blockers (P1-8)
  const activeBotId = bots.length > 1 && selectedBotId && bots.some((b) => b.id === selectedBotId) ? selectedBotId : null
  const openTotalCount = activeTasks.length
  const botScoped = useMemo(
    () => (activeBotId ? activeTasks.filter((t) => t.participants.some((p) => p.botId === activeBotId && p.status !== "done")) : activeTasks),
    [activeBotId, activeTasks],
  )
  const blockedCount = useMemo(() => botScoped.reduce((n, t) => (t.status === "blocked" ? n + 1 : n), 0), [botScoped])
  const activeOnlyBlocked = onlyBlocked && blockedCount > 0
  const filtered = useMemo(() => (activeOnlyBlocked ? botScoped.filter((t) => t.status === "blocked") : botScoped), [activeOnlyBlocked, botScoped])
  const statusGroups = useMemo(() => (groupBy === "status" ? groupTasksByStatus(filtered) : []), [filtered, groupBy])
  const botGroups = useMemo(() => (groupBy === "bot" ? groupTasksByBot(filtered) : []), [filtered, groupBy])
  const hasActiveFilter = groupBy !== "status" || activeBotId !== null || activeOnlyBlocked
  const filterSummary = [bots.find((b) => b.id === activeBotId)?.name, activeOnlyBlocked && "Blocked", groupBy === "bot" && "By bot"].filter(Boolean).join(" · ")
  const toggleGroupExpanded = (key: string) =>
    setExpandedGroups((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })

  const showBotMeta = activeBotId === null

  return (
    <div data-slot="bot-tasks-overview" data-testid="bot-tasks-overview" data-group-by={groupBy} className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", className)}>
      <header data-slot="combo-card-header" className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-border/45 px-3 sm:h-10 sm:min-h-10">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <h3 data-slot="active-sessions-section-heading" className="shrink-0 text-sm font-semibold text-foreground">Tasks</h3>
          {openTotalCount > 0 && <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground/75">{openTotalCount}</span>}
          {filterSummary && !hideActions && <span className="min-w-0 truncate text-xs text-muted-foreground/75">· {filterSummary}</span>}
        </div>
        <div className={cn("isolate flex shrink-0 items-center gap-0.5 transition-opacity duration-180 motion-reduce:transition-none", hideActions && "pointer-events-none opacity-0")}>
          <IconButton
            ref={triggerRef} type="button" variant="ghost" size="icon-sm"
            data-testid="tasks-filter-trigger" data-filtered={hasActiveFilter ? "true" : undefined} aria-label="Filter tasks" aria-expanded={filterOpen} tooltip="Filter"
            className={cn("size-11 rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground sm:size-6", (filterOpen || hasActiveFilter) && "bg-accent/70 text-primary")}
            onClick={() => setFilterOpen((p) => !p)}
          >
            <ListFilter className="size-3.5" />
          </IconButton>
          {showClose && onClose && (
            <IconButton type="button" variant="ghost" size="icon-sm" data-slot="active-sessions-close" data-testid={tid.serverRailActiveSessionsClose} aria-label="Close tasks" tooltip="Close" className="size-11 rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground sm:size-6" onClick={onClose}>
              <X className="size-3.5" />
            </IconButton>
          )}
        </div>
      </header>

      {filterOpen && !hideActions && (
        <div ref={menuRef} role="dialog" aria-label="Filter tasks" data-slot="tasks-filter-menu" data-testid="tasks-filter-menu" className="absolute top-11 right-2.5 z-30 w-50 rounded-xl border border-border bg-popover p-1.5 shadow-lg sm:top-10">
          <div className="px-2 py-1 text-xs font-medium text-muted-foreground/80">Group by</div>
          {(["status", "bot"] as const).map((m) => (
            <FilterMenuItem key={m} testId={`overview-groupby-${m}`} active={groupBy === m} onClick={() => { setGroupBy(m); setFilterOpen(false) }}>
              <span>{m === "status" ? "By status" : "By bot"}</span>
            </FilterMenuItem>
          ))}
          {bots.length > 1 && (
            <>
              <Separator className="my-1" />
              <div className="px-2 py-1 text-xs font-medium text-muted-foreground/80">Bot</div>
              <FilterMenuItem testId="overview-bot-filter-all" active={activeBotId === null} onClick={() => { setSelectedBotId(null); setFilterOpen(false) }}><span>All bots</span></FilterMenuItem>
              {bots.map((bot) => (
                <FilterMenuItem key={bot.id} testId={`overview-bot-filter-${bot.id}`} active={activeBotId === bot.id} onClick={() => { setSelectedBotId((p) => (p === bot.id ? null : bot.id)); setFilterOpen(false) }}>
                  <span className="flex min-w-0 items-center gap-2"><Avatar label={bot.avatar || avatarInitial(bot.name)} seed={bot.id} size={16} /><span className="truncate">{bot.name}</span></span>
                </FilterMenuItem>
              ))}
            </>
          )}
          {blockedCount > 0 && (
            <>
              <Separator className="my-1" />
              <FilterMenuItem testId="overview-filter-blocked" active={activeOnlyBlocked} onClick={() => { setOnlyBlocked((p) => !p); setFilterOpen(false) }}>
                <span className="flex items-center gap-1.5"><TaskStatusGlyph status="blocked" size="sm" /><span>Blocked only</span></span>
              </FilterMenuItem>
            </>
          )}
        </div>
      )}

      <ScrollAreaRoot className="min-h-0 flex-1 overflow-hidden">
        <ScrollAreaViewport
          data-slot="combo-card-scroll"
          aria-label="Bot tasks"
          className={cn("h-full w-full touch-pan-y overflow-x-hidden overflow-y-auto overscroll-y-contain scroll-fade-y scroll-fade-4", !stacked && "max-h-[min(29rem,calc(100dvh-11rem))]")}
        >
          <ScrollAreaContent className="flex flex-col px-2 py-2">
            {filtered.length === 0 ? (
              <div data-slot="bot-tasks-overview-empty" className="flex flex-col items-center justify-center px-4 py-12 text-center">
                <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">When a bot takes something on, it shows up here.</p>
              </div>
            ) : groupBy === "status" ? (
              <div className="flex flex-col gap-3.5">
                {statusGroups.map((group) => {
                  if (group.tasks.length === 0) return null
                  const meta = TASK_STATUS_META[group.status]
                  return (
                    <section key={group.status} data-slot="overview-status-group" data-task-group={group.status} aria-label={meta.label} className="flex flex-col">
                      <div className="flex items-center justify-between px-2 pb-1 text-xs font-medium text-muted-foreground/80">
                        <span>{meta.label}</span>
                        <span className="font-mono text-xs tabular-nums text-muted-foreground/70">{group.tasks.length}</span>
                      </div>
                      <TaskRowsList tasks={group.tasks} serverNameFor={serverNameFor} groupKey={group.status} expanded={expandedGroups.has(group.status)} showBotMeta={showBotMeta} onToggleShowAll={toggleGroupExpanded} onSelectTask={onSelectTask} />
                    </section>
                  )
                })}
              </div>
            ) : (
              <div className="flex flex-col gap-3.5">
                {botGroups.map((bg) => (
                  <section key={bg.botId} data-slot="overview-bot-group" data-bot-group={bg.botId} aria-label={bg.botName} className="flex flex-col">
                    <div className="flex items-center gap-2 px-2 pb-1">
                      <Avatar label={bg.botAvatar || avatarInitial(bg.botName)} seed={bg.botId} size={18} />
                      <span className="text-xs font-semibold text-foreground">{bg.botName}</span>
                      <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground/70">{bg.activeTasks.length}</span>
                    </div>
                    <TaskRowsList tasks={bg.activeTasks} serverNameFor={serverNameFor} groupKey={`bot:${bg.botId}`} testIdSuffix={bg.botId} expanded={expandedGroups.has(`bot:${bg.botId}`)} showBotMeta={false} onToggleShowAll={toggleGroupExpanded} onSelectTask={onSelectTask} />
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
