"use client"

import { useMemo, useRef, useState, type ReactNode } from "react"
import { Check, ChevronRight, ListFilter, X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { useEscapeKey } from "@/hooks/community/use-bot-tasks"
import { useOutsideDismiss } from "@/hooks/use-outside-dismiss"
import { formatRelativeTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import { countOpenBotTasks, groupTasksByBot, groupTasksByStatus, type BotTask, type TaskOverviewGroupBy } from "@/lib/community/models/bot-task"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { BotAvatarStack, TASK_STATUS_META, TaskStatusGlyph } from "./task-status-indicator"

const MAX_VISIBLE_ROWS = 5
const FILTER_ITEM_CLS = "flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/65 active:scale-[0.98] sm:min-h-7"
const GROUP_TOGGLE_CLS = "flex min-h-11 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7"

const compactTime = (iso: string) => formatRelativeTime(iso).replace(" ago", "")

function FilterMenuItem({ testId, active, onClick, children }: { testId: string; active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" data-testid={testId} aria-pressed={active} onClick={onClick} className={FILTER_ITEM_CLS}>
      {children}
      {active && <Check isAnimated={false} className="size-3.5 shrink-0 text-primary" />}
    </button>
  )
}

function FlatTaskRow({ task, testIdSuffix, showBotAvatar, onSelect }: { task: BotTask; testIdSuffix?: string; showBotAvatar: boolean; onSelect: () => void }) {
  const showBlocker = task.status === "blocked" && Boolean(task.latestNote?.trim())
  const testId = testIdSuffix ? `overview-task-row-${task.id}-${testIdSuffix}` : `overview-task-row-${task.id}`
  return (
    <button
      type="button" data-slot="overview-task-row" data-testid={testId} data-task-status={task.status} onClick={onSelect}
      className={cn("flex min-h-11 w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted/45 active:translate-y-px focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none", showBlocker ? "sm:min-h-11" : "items-center sm:min-h-9.5")}
    >
      <span aria-hidden="true" className={cn("inline-flex shrink-0 items-center", showBlocker && "mt-0.75")}><TaskStatusGlyph status={task.status} size="sm" /></span>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 truncate text-sm font-medium leading-snug text-foreground">{task.title}</span>
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {showBotAvatar && !showBlocker && <BotAvatarStack participants={task.participants} size={14} />}
            <time dateTime={task.updatedAt} className="whitespace-nowrap text-xs tabular-nums text-muted-foreground/75" suppressHydrationWarning>{compactTime(task.updatedAt)}</time>
          </span>
        </div>
        {showBlocker && (
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
            {showBotAvatar && <BotAvatarStack participants={task.participants} size={14} />}
            <p className="min-w-0 truncate text-xs leading-snug text-muted-foreground">{task.latestNote}</p>
          </div>
        )}
      </div>
    </button>
  )
}

function TaskRowsList({ tasks, groupKey, testIdSuffix, expanded, showBotAvatar, onToggleShowAll, onSelectTask }: {
  tasks: readonly BotTask[]; groupKey: string; testIdSuffix?: string; expanded: boolean; showBotAvatar: boolean
  onToggleShowAll?: (key: string) => void; onSelectTask: (task: BotTask) => void
}) {
  const visible = expanded ? tasks : tasks.slice(0, MAX_VISIBLE_ROWS)
  const hidden = tasks.length - visible.length
  return (
    <div className="flex flex-col divide-y divide-border/35">
      {visible.map((t) => <FlatTaskRow key={`${groupKey}:${t.id}`} task={t} testIdSuffix={testIdSuffix} showBotAvatar={showBotAvatar} onSelect={() => onSelectTask(t)} />)}
      {hidden > 0 && onToggleShowAll && (
        <button type="button" data-testid={`overview-show-more-${groupKey}`} onClick={() => onToggleShowAll(groupKey)} className="min-h-11 px-2 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7">
          Show {hidden} more
        </button>
      )}
    </div>
  )
}

function CollapsibleDoneSection({ label, count, expanded, testId, onToggle, children }: {
  label: string; count: number; expanded: boolean; testId: string; onToggle: () => void; children: ReactNode
}) {
  return (
    <>
      <button type="button" data-testid={testId} aria-expanded={expanded} onClick={onToggle} className={GROUP_TOGGLE_CLS}>
        <ChevronRight isAnimated={false} aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform duration-150", expanded && "rotate-90")} />
        <span>{label}</span>
        <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground/75">{count}</span>
      </button>
      {expanded && children}
    </>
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
  const [doneExpanded, setDoneExpanded] = useState(false)
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const [botDoneExpanded, setBotDoneExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useOutsideDismiss(
    filterOpen,
    () => setFilterOpen(false),
    (target) => Boolean(target instanceof Node && (menuRef.current?.contains(target) || triggerRef.current?.contains(target))),
  )
  useEscapeKey(filterOpen, () => { setFilterOpen(false); triggerRef.current?.focus() })

  const bots = useMemo(() => {
    const map = new Map<string, { id: string; name: string; avatar?: string; activeCount: number }>()
    for (const task of tasks) {
      for (const p of task.participants) {
        const entry = map.get(p.botId) ?? { id: p.botId, name: p.botName, avatar: p.botAvatar, activeCount: 0 }
        if (p.status !== "done") entry.activeCount += 1
        map.set(p.botId, entry)
      }
    }
    return [...map.values()].sort((a, b) => b.activeCount - a.activeCount || a.name.localeCompare(b.name))
  }, [tasks])

  // Auto-release stale filters when WS updates remove the filtered bot or resolve all blockers (P1-8)
  const activeBotId = bots.length > 1 && selectedBotId && bots.some((b) => b.id === selectedBotId) ? selectedBotId : null
  const openTotalCount = useMemo(() => countOpenBotTasks(tasks), [tasks])
  const botScoped = useMemo(() => (activeBotId ? tasks.filter((t) => t.participants.some((p) => p.botId === activeBotId)) : tasks), [activeBotId, tasks])
  const blockedCount = useMemo(() => botScoped.reduce((n, t) => (t.status === "blocked" ? n + 1 : n), 0), [botScoped])
  const activeOnlyBlocked = onlyBlocked && blockedCount > 0
  const filtered = useMemo(() => (activeOnlyBlocked ? botScoped.filter((t) => t.status === "blocked") : botScoped), [activeOnlyBlocked, botScoped])
  const statusGroups = useMemo(() => (groupBy === "status" ? groupTasksByStatus(filtered) : []), [filtered, groupBy])
  const botGroups = useMemo(() => (groupBy === "bot" ? groupTasksByBot(filtered) : []), [filtered, groupBy])
  const hasActiveFilter = groupBy !== "status" || activeBotId !== null || activeOnlyBlocked
  const filterSummary = [bots.find((b) => b.id === activeBotId)?.name, activeOnlyBlocked && "Blocked", groupBy === "bot" && "By bot"].filter(Boolean).join(" · ")
  const toggleSet = (setter: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>, key: string) =>
    setter((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })

  const showAvatars = bots.length > 1 && activeBotId === null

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

      <ScrollAreaRoot className="min-h-0 flex-1">
        <ScrollAreaViewport aria-label="Bot tasks" className={cn("w-full overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4", !stacked && "max-h-[min(27rem,calc(100dvh-11rem))]")}>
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
                  const rows = <TaskRowsList tasks={group.tasks} groupKey={group.status} expanded={expandedGroups.has(group.status)} showBotAvatar={showAvatars} onToggleShowAll={(k) => toggleSet(setExpandedGroups, k)} onSelectTask={onSelectTask} />
                  return (
                    <section key={group.status} data-slot="overview-status-group" data-task-group={group.status} aria-label={meta.label} className="flex flex-col">
                      {group.status === "done" ? (
                        <CollapsibleDoneSection label={meta.label} count={group.tasks.length} expanded={doneExpanded} testId="overview-group-toggle-done" onToggle={() => setDoneExpanded((p) => !p)}>{rows}</CollapsibleDoneSection>
                      ) : (
                        <>
                          <div className="flex items-center justify-between px-2 pb-1 text-xs font-medium text-muted-foreground/80">
                            <span>{meta.label}</span>
                            <span className="font-mono text-xs tabular-nums text-muted-foreground/70">{group.tasks.length}</span>
                          </div>
                          {rows}
                        </>
                      )}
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
                    {bg.activeTasks.length > 0 && <TaskRowsList tasks={bg.activeTasks} groupKey={`bot:${bg.botId}`} testIdSuffix={bg.botId} expanded={expandedGroups.has(`bot:${bg.botId}`)} showBotAvatar={false} onToggleShowAll={(k) => toggleSet(setExpandedGroups, k)} onSelectTask={onSelectTask} />}
                    {bg.doneTasks.length > 0 && (
                      <div className="mt-0.5 flex flex-col">
                        <CollapsibleDoneSection label="Done" count={bg.doneTasks.length} expanded={botDoneExpanded.has(bg.botId)} testId={`overview-bot-done-toggle-${bg.botId}`} onToggle={() => toggleSet(setBotDoneExpanded, bg.botId)}>
                          <TaskRowsList tasks={bg.doneTasks} groupKey={`bot-done:${bg.botId}`} testIdSuffix={bg.botId} expanded showBotAvatar={false} onSelectTask={onSelectTask} />
                        </CollapsibleDoneSection>
                      </div>
                    )}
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
