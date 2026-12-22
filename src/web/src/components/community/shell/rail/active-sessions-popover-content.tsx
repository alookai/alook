"use client"

import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronRight, Home, X } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Avatar } from "@/components/community/community-avatar"
import { BotTaskSpinner } from "@/components/community/channels/dm/bot-task-spinner"
import { DmSidebarBotTasksFolder } from "@/components/community/channels/dm/dm-sidebar-bot-tasks"
import {
  BotTasksOverview,
  type BotTask,
  type TaskOverviewGroupBy,
} from "@/components/community/tasks"
import taskStyles from "@/components/community/tasks/tasks.module.css"
import { WorkRunningBars } from "@/components/community/work/work-running-bars"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { activeSessionsWorkThreadsQueryOptions, type WorkThreadsCacheData } from "@/hooks/community/use-active-sessions"
import { useCreateOrGetDm } from "@/hooks/community/mutations"
import { toastApiError } from "@/lib/api/client"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { findCachedActiveDmId } from "@/lib/community/channels/dm-cache"
import { formatSessionModelLabel } from "@/lib/community/bots/model-logo-provider"
import { dmHref, workThreadHref } from "@/lib/community/navigation/community-route"
import { formatActiveSessionsCount, type ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { tid } from "@/lib/community/testids"
import { communityKeys } from "@/lib/query-keys"
import { cn } from "@/lib/utils"

export type ActiveSessionsComboCard = "live" | "tasks"

const SWIPE_AXIS_LOCK_PX = 8
const SWIPE_AXIS_RATIO = 1.25
const SWIPE_COMMIT_PX = 48
const SWIPE_FLICK_PX = 22
const SWIPE_FLICK_VELOCITY = 0.28

type ActiveSessionsPopoverBodyProps = {
  snapshot: ActiveSessionsSnapshot
  showClose?: boolean
  onClose?: () => void
  onOpenBot?: (botId: string) => void
  onOpenThread?: (channelId: string) => void
  tasks?: readonly BotTask[]
  initialCard?: ActiveSessionsComboCard
  initialGroupBy?: TaskOverviewGroupBy
  initialFilterOpen?: boolean
  selectedTaskId?: string | null
  onSelectTask?: (task: BotTask) => void
}

const SectionHeading = ({ title, showClose, onClose }: { title: string; showClose?: boolean; onClose?: () => void }) => (
  <div className="flex min-h-7 items-center justify-between gap-2 px-2">
    <h3 data-slot="active-sessions-section-heading" className="text-xs font-semibold text-muted-foreground/80">{title}</h3>
    {showClose && onClose && (
      <IconButton type="button" variant="ghost" size="icon-sm" data-slot="active-sessions-close" data-testid={tid.serverRailActiveSessionsClose} aria-label="Close active sessions" tooltip="Close" className="rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground sm:size-6" onClick={onClose}>
        <X className="size-3.5" />
      </IconButton>
    )}
  </div>
)

function InlineModelIcon({ provider }: { provider?: string | null }) {
  if (!provider) return null
  return (
    <span
      data-slot="active-sessions-model-icon"
      data-provider={provider}
      aria-hidden="true"
      className="inline-flex size-3 shrink-0 items-center justify-center text-foreground/60"
    >
      <ProviderLogo provider={provider} className="size-3 shrink-0" />
    </span>
  )
}

function ActiveSessionsLiveList({
  snapshot,
  showClose = false,
  onClose,
  onOpenBot,
  onOpenThread,
  stacked = false,
}: {
  snapshot: ActiveSessionsSnapshot
  showClose?: boolean
  onClose?: () => void
  onOpenBot?: (botId: string) => void
  onOpenThread?: (channelId: string) => void
  stacked?: boolean
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = (key: string) => setCollapsed((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })
  const openBot = (botId: string) => { onOpenBot?.(botId); onClose?.() }
  const openThread = (channelId: string) => { onOpenThread?.(channelId); onClose?.() }
  const hasBots = snapshot.botGroups.length > 0

  return (
    <ScrollAreaRoot className="min-h-0 flex-1">
      <ScrollAreaViewport
        aria-label="Active sessions"
        className={cn(
          "w-full overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4",
          !stacked && "max-h-[min(32rem,calc(100dvh-7.5rem))]",
        )}
      >
        <ScrollAreaContent className="flex flex-col p-2">
          {hasBots && (
            <section aria-label="Bots" className="flex flex-col">
              {!stacked && <SectionHeading title="Bots" showClose={showClose} onClose={onClose} />}
              <ul className="flex flex-col">
                {snapshot.botGroups.map((group) => {
                  const hasTasks = group.tasks.length > 0
                  const key = `bot:${group.botId}`
                  const isExpanded = !collapsed.has(key)
                  const folderId = tid.serverRailActiveSessionsBotTasksFolder(group.botId)
                  const displayModel = formatSessionModelLabel(group.modelProvider, group.modelLabel)
                  const showMetaLine = Boolean(group.modelProvider || displayModel || hasTasks)
                  return (
                    <li key={group.botId} data-testid={tid.serverRailActiveSessionsBotGroup(group.botId)} className="flex min-w-0 flex-col">
                      <div
                        data-slot="active-sessions-bot-row"
                        className={cn(
                          "group/dm-row relative flex w-full items-center rounded-lg px-2 transition-colors duration-150",
                          hasTasks && isExpanded ? "pt-2 pb-1" : "py-2",
                        )}
                      >
                        <button
                          type="button"
                          data-testid={tid.serverRailActiveSessionsBotRow(group.botId)}
                          aria-label={`Open ${group.name}`}
                          title={group.modelLabel ?? undefined}
                          onClick={() => openBot(group.botId)}
                          className="absolute inset-0 cursor-pointer rounded-lg focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        />
                        <span data-slot="active-sessions-bot-avatar" className="pointer-events-none relative z-10 inline-flex shrink-0">
                          <Avatar
                            label={group.avatar || group.name}
                            seed={group.botId}
                            size={32}
                            presence="online"
                            ringColor="var(--tn-paper-raised,var(--popover))"
                          />
                        </span>
                        <div className="pointer-events-none relative z-10 ml-3 min-w-0 flex-1 text-left">
                          <div className="truncate text-sm leading-tight font-semibold text-foreground">{group.name}</div>
                          <div
                            data-slot="active-sessions-bot-meta"
                            className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs leading-tight text-muted-foreground/80"
                          >
                            <span
                              data-slot="active-sessions-bot-status"
                              data-status={group.isWorking ? "working" : "idle"}
                              aria-hidden="true"
                              className="inline-flex h-4 w-3 shrink-0 items-center justify-center"
                            >
                              {group.isWorking ? (
                                <BotTaskSpinner />
                              ) : (
                                <Home
                                  data-slot="active-sessions-bot-idle-icon"
                                  className="size-3 text-muted-foreground/75"
                                  strokeWidth={1.9}
                                />
                              )}
                            </span>
                            <span className="sr-only">{group.isWorking ? "Working" : "Idle"}</span>
                            {showMetaLine && (
                              <span className="flex min-w-0 items-center gap-1">
                                <InlineModelIcon provider={group.modelProvider} />
                                {displayModel && (
                                  <span data-slot="active-sessions-bot-model" className="min-w-0 truncate font-mono">
                                    {displayModel}
                                  </span>
                                )}
                                {(group.modelProvider || displayModel) && hasTasks && (
                                  <span aria-hidden="true" className="shrink-0 text-muted-foreground/60">·</span>
                                )}
                                {hasTasks && (
                                  <span data-slot="active-sessions-bot-task-count" className="shrink-0 tabular-nums">
                                    {group.tasks.length} {group.tasks.length === 1 ? "task" : "tasks"}
                                  </span>
                                )}
                              </span>
                            )}
                          </div>
                        </div>
                        {hasTasks && (
                          <IconButton
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            data-slot="dm-bot-tasks-toggle"
                            data-testid={tid.serverRailActiveSessionsBotTasksToggle(group.botId)}
                            tooltip={isExpanded ? "Collapse tasks" : "Expand tasks"}
                            aria-expanded={isExpanded}
                            aria-controls={isExpanded ? folderId : undefined}
                            className="relative z-10 ml-2 shrink-0 rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground max-sm:after:-inset-2 sm:size-6"
                            onClick={(e) => { e.stopPropagation(); toggle(key) }}
                          >
                            <ChevronRight className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", isExpanded && "rotate-90")} />
                          </IconButton>
                        )}
                      </div>
                      {hasTasks && (
                        <DmSidebarBotTasksFolder
                          botId={group.botId}
                          tasks={group.tasks}
                          expanded={isExpanded}
                          defaultShowAll
                          fallbackModelProvider={group.modelProvider}
                          fallbackModelLabel={group.modelLabel}
                          testIds={{ folder: folderId, row: tid.serverRailActiveSessionsBotTasksRow, showMore: tid.serverRailActiveSessionsBotTasksShowMore(group.botId) }}
                        />
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {snapshot.workbenchGroups.length > 0 && (
            <section aria-label="Workbench" className={cn("flex flex-col", hasBots && "mt-1.5 border-t border-border/50 pt-1.5")}>
              <SectionHeading title="Workbench" showClose={!hasBots && showClose} onClose={onClose} />
              <ul className="flex flex-col">
                {snapshot.workbenchGroups.map((project) => {
                  const key = `proj:${project.projectKey}`
                  const isCollapsed = collapsed.has(key)
                  return (
                    <li key={project.projectKey} data-testid={tid.serverRailActiveSessionsProjectGroup(project.projectKey)} className="flex min-w-0 flex-col pb-0.5">
                      <button
                        type="button"
                        data-slot="active-sessions-project-toggle"
                        aria-expanded={!isCollapsed}
                        onClick={() => toggle(key)}
                        className="flex min-h-7.5 w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2 py-0.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:py-1"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          <ChevronRight data-slot="active-sessions-project-chevron" className={cn("size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-180 ease-continuity motion-reduce:transition-none", !isCollapsed && "rotate-90")} aria-hidden="true" />
                          <span className="min-w-0 truncate font-semibold text-foreground/90">{project.projectName}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {isCollapsed && (
                            <span data-slot="active-sessions-project-collapsed-running" className="inline-flex items-center gap-1 font-mono text-xs text-(--status-online) tabular-nums" aria-label={`${project.threads.length} running`}>
                              <WorkRunningBars size="sm" align="center" />
                              <span>{project.threads.length}</span>
                            </span>
                          )}
                          <span data-slot="active-sessions-project-count" className="inline-grid w-7 shrink-0 place-items-center font-mono text-xs text-muted-foreground/65 tabular-nums sm:w-6">{project.threads.length}</span>
                        </span>
                      </button>
                      {!isCollapsed && project.threads.map((thread, index) => {
                        const displayThreadModel = formatSessionModelLabel(thread.modelProvider, thread.modelLabel)
                        const showThreadMeta = Boolean(thread.modelProvider || displayThreadModel)
                        return (
                          <div key={thread.channelId} data-slot="active-sessions-wb-thread-wrap" data-first={index === 0 ? "true" : undefined} data-last={index === project.threads.length - 1 ? "true" : undefined} className="relative pb-0.5 pl-5.5">
                            <button
                              type="button"
                              data-slot="active-sessions-thread-row"
                              data-testid={tid.serverRailActiveSessionsThreadRow(thread.channelId)}
                              title={thread.modelLabel ?? undefined}
                              onClick={() => openThread(thread.channelId)}
                              className="flex min-h-7.5 w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            >
                              <span data-slot="active-sessions-thread-bars" className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
                                <WorkRunningBars size="sm" align="center" />
                              </span>
                              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span title={thread.title} data-slot="active-sessions-thread-title" className="min-w-0 truncate text-xs leading-snug font-medium text-foreground/85">{thread.title}</span>
                                {showThreadMeta && (
                                  <span data-slot="active-sessions-thread-meta" className="flex min-w-0 items-center gap-1 text-xs leading-tight text-muted-foreground/80">
                                    <InlineModelIcon provider={thread.modelProvider} />
                                    {displayThreadModel && (
                                      <span data-slot="active-sessions-thread-model" className="min-w-0 truncate font-mono">{displayThreadModel}</span>
                                    )}
                                  </span>
                                )}
                              </span>
                            </button>
                          </div>
                        )
                      })}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar />
    </ScrollAreaRoot>
  )
}

function ActiveSessionsPopoverBodyView({
  snapshot,
  showClose = false,
  onClose,
  onOpenBot,
  onOpenThread,
  tasks,
  initialCard,
  initialGroupBy = "status",
  initialFilterOpen = false,
  selectedTaskId = null,
  onSelectTask,
}: ActiveSessionsPopoverBodyProps) {
  const hasRunning = snapshot.total > 0
  const hasTasks = Boolean(tasks && tasks.length > 0)
  const isStacked = hasRunning && hasTasks

  const [frontCard, setFrontCard] = useState<ActiveSessionsComboCard>(() => {
    if (initialCard) return initialCard
    return hasRunning ? "live" : "tasks"
  })
  const [swapCount, setSwapCount] = useState(0)
  const [entering, setEntering] = useState(true)
  const [groupBy, setGroupBy] = useState<TaskOverviewGroupBy>(initialGroupBy)

  const viewportRef = useRef<HTMLDivElement>(null)
  const settleTimerRef = useRef<number | null>(null)
  const gestureRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startTime: number
    axis: "pending" | "horizontal" | "vertical"
  } | null>(null)

  const swapCards = useCallback((target?: ActiveSessionsComboCard) => {
    setEntering(false)
    setFrontCard((prev) => {
      const next = target ?? (prev === "live" ? "tasks" : "live")
      if (next !== prev) setSwapCount((c) => c + 1)
      return next
    })
  }, [])

  const openTask = useCallback((task: BotTask) => {
    onSelectTask?.(task)
    onClose?.()
  }, [onClose, onSelectTask])

  const bindViewportRef = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node
    if (!node && settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
  }, [])

  const applyDragVars = useCallback((dx: number, progress: number) => {
    const el = viewportRef.current
    if (!el) return
    el.style.setProperty("--combo-drag-x", `${dx}px`)
    el.style.setProperty("--combo-drag-p", `${progress}`)
  }, [])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isStacked || !event.isPrimary) return
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable='true']")) {
      return
    }
    setEntering(false)
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: event.timeStamp || Date.now(),
      axis: "pending",
    }
  }, [isStacked])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    const dx = event.clientX - gesture.startX
    const dy = event.clientY - gesture.startY
    if (gesture.axis === "pending") {
      if (Math.hypot(dx, dy) < SWIPE_AXIS_LOCK_PX) return
      if (Math.abs(dx) > Math.abs(dy) * SWIPE_AXIS_RATIO) {
        gesture.axis = "horizontal"
        event.currentTarget.setPointerCapture?.(event.pointerId)
        viewportRef.current?.setAttribute("data-deck-phase", "dragging")
      } else {
        gesture.axis = "vertical"
        gestureRef.current = null
        return
      }
    }
    if (gesture.axis !== "horizontal") return
    const width = viewportRef.current?.clientWidth || 340
    const clampedDx = Math.max(-width * 0.45, Math.min(width * 0.45, dx))
    const progress = Math.min(1, Math.abs(clampedDx) / (width * 0.45))
    applyDragVars(clampedDx, progress)
  }, [applyDragVars])

  const finishGesture = useCallback((event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    gestureRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    if (gesture.axis !== "horizontal") return
    const dx = event.clientX - gesture.startX
    const elapsed = Math.max(1, (event.timeStamp || Date.now()) - gesture.startTime)
    const velocity = Math.abs(dx) / elapsed
    const committed = !cancelled && (
      Math.abs(dx) >= SWIPE_COMMIT_PX
      || (Math.abs(dx) >= SWIPE_FLICK_PX && velocity >= SWIPE_FLICK_VELOCITY)
    )
    const el = viewportRef.current
    applyDragVars(0, 0)
    if (committed) {
      el?.setAttribute("data-deck-phase", "idle")
      swapCards()
    } else if (el) {
      el.setAttribute("data-deck-phase", "settling")
      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = null
        viewportRef.current?.setAttribute("data-deck-phase", "idle")
      }, 250)
    }
  }, [applyDragVars, swapCards])

  const onDeckKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!isStacked) return
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable='true']")) {
      return
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault()
      swapCards()
    }
  }, [isStacked, swapCards])

  // Single-card mode: Live only (100% identical to original Combo when tasks omitted or empty)
  if (!hasTasks) {
    return (
      <ActiveSessionsLiveList
        snapshot={snapshot}
        showClose={showClose}
        onClose={onClose}
        onOpenBot={onOpenBot}
        onOpenThread={onOpenThread}
      />
    )
  }

  // Single-card mode: Tasks only (running === 0 && openTasksCount > 0, zero phantom back card)
  if (!hasRunning && tasks) {
    return (
      <BotTasksOverview
        tasks={tasks}
        selectedTaskId={selectedTaskId}
        onSelectTask={openTask}
        groupBy={groupBy}
        onGroupByChange={setGroupBy}
        showClose={showClose}
        onClose={onClose}
        initialFilterOpen={initialFilterOpen}
      />
    )
  }

  // 2-Card Inbox-Style Fanned Stack (Live + Tasks)
  const swapTick = swapCount === 0 ? undefined : swapCount % 2 === 1 ? "a" : "b"
  const liveRole = frontCard === "live" ? "front" : "back"
  const tasksRole = frontCard === "tasks" ? "front" : "back"
  const liveDisplayCount = formatActiveSessionsCount(snapshot.total)

  return (
    <div
      data-slot="combo-card-deck"
      data-testid="combo-card-deck"
      data-front-card={frontCard}
      data-base-ui-swipe-ignore="x"
      className={taskStyles.comboDeckStage}
      onKeyDown={onDeckKeyDown}
    >
      <div
        ref={bindViewportRef}
        data-slot="combo-card-deck-viewport"
        data-deck-phase="idle"
        data-deck-entering={entering ? "true" : undefined}
        className={taskStyles.comboDeckViewport}
        onAnimationEnd={() => { if (entering) setEntering(false) }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishGesture(e, false)}
        onPointerCancel={(e) => finishGesture(e, true)}
      >
        {/* Card 1: Live */}
        <div
          data-slot="combo-deck-slot"
          data-deck-card="live"
          data-deck-role={liveRole}
          data-swap-tick={swapTick}
          className={taskStyles.comboDeckSlot}
        >
          <article
            data-slot="combo-deck-card"
            data-testid="combo-card-live"
            className={taskStyles.comboDeckCard}
          >
            <header
              data-slot="combo-card-header"
              className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/45 px-3"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-(--status-online)" />
                <h3 data-slot="active-sessions-section-heading" className="shrink-0 text-sm font-semibold text-foreground">
                  Live
                </h3>
                <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground/75">
                  {liveDisplayCount}
                </span>
              </div>
              {showClose && onClose && (
                <IconButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  tabIndex={liveRole === "back" ? -1 : undefined}
                  data-slot="active-sessions-close"
                  data-testid={tid.serverRailActiveSessionsClose}
                  aria-label="Close active sessions"
                  tooltip="Close"
                  className={cn(
                    "isolate shrink-0 rounded-md text-muted-foreground transition-opacity duration-180 hover:bg-sidebar-accent hover:text-foreground motion-reduce:transition-none sm:size-6",
                    liveRole === "back" && "pointer-events-none opacity-0",
                  )}
                  onClick={onClose}
                >
                  <X className="size-3.5" />
                </IconButton>
              )}
            </header>

            <ActiveSessionsLiveList
              snapshot={snapshot}
              showClose={false}
              onClose={onClose}
              onOpenBot={onOpenBot}
              onOpenThread={onOpenThread}
              stacked
            />

            <span aria-hidden="true" className={taskStyles.comboDeckBackScrim} />
            <button
              type="button"
              data-testid="combo-deck-peek-live"
              aria-label="Show Live card"
              aria-hidden={liveRole === "front" || undefined}
              tabIndex={liveRole === "back" ? 0 : -1}
              onClick={() => swapCards("live")}
              className={cn(
                "absolute inset-0 z-30 rounded-2xl bg-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                liveRole === "back" ? "cursor-pointer" : "pointer-events-none",
              )}
            />
          </article>
        </div>

        {/* Card 2: Tasks */}
        <div
          data-slot="combo-deck-slot"
          data-deck-card="tasks"
          data-deck-role={tasksRole}
          data-swap-tick={swapTick}
          className={taskStyles.comboDeckSlot}
        >
          <article
            data-slot="combo-deck-card"
            data-testid="combo-card-tasks"
            className={taskStyles.comboDeckCard}
          >
            <BotTasksOverview
              tasks={tasks!}
              selectedTaskId={selectedTaskId}
              onSelectTask={openTask}
              groupBy={groupBy}
              onGroupByChange={setGroupBy}
              showClose={showClose}
              onClose={onClose}
              isBackCard={tasksRole === "back"}
              initialFilterOpen={initialFilterOpen}
              stacked
            />

            <span aria-hidden="true" className={taskStyles.comboDeckBackScrim} />
            <button
              type="button"
              data-testid="combo-deck-peek-tasks"
              aria-label="Show Tasks card"
              aria-hidden={tasksRole === "front" || undefined}
              tabIndex={tasksRole === "back" ? 0 : -1}
              onClick={() => swapCards("tasks")}
              className={cn(
                "absolute inset-0 z-30 rounded-2xl bg-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                tasksRole === "back" ? "cursor-pointer" : "pointer-events-none",
              )}
            />
          </article>
        </div>
      </div>
    </div>
  )
}

function ActiveSessionsLivePopoverBody(props: ActiveSessionsPopoverBodyProps) {
  const queryClient = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()
  const createOrGetDm = useCreateOrGetDm()
  const openingBotRef = useRef(false)
  const [openedAt] = useState(() => Date.now())
  const workThreadsState = queryClient.getQueryState<WorkThreadsCacheData>(communityKeys.workThreads())
  const cachedThreadIds = workThreadsState?.data
    ? new Set(workThreadsState.data.threads.map((t) => t.channelId))
    : null
  const hasUncachedWorkbenchThread = props.snapshot.workbenchGroups.some((g) =>
    g.threads.some((t) => !t.modelProvider && !cachedThreadIds?.has(t.channelId)),
  )
  const failedRecently =
    workThreadsState?.status === "error"
    && openedAt - workThreadsState.errorUpdatedAt < 60_000
  useQuery({
    ...activeSessionsWorkThreadsQueryOptions(),
    enabled: hasUncachedWorkbenchThread && !failedRecently,
    retry: false,
    refetchOnReconnect: false,
  })
  const openBot = (botId: string) => {
    if (props.onOpenBot) { props.onOpenBot(botId); return }
    const nav = registry?.runtime.ui.get().uiHandlers.navigatePath
    if (!nav) return
    const cachedDmId = findCachedActiveDmId(queryClient, botId)
    if (cachedDmId) { nav(dmHref(cachedDmId)); return }
    if (openingBotRef.current) return
    openingBotRef.current = true
    void createOrGetDm.mutateAsync({ userId: botId })
      .then(({ conversation }) => registry?.runtime.ui.get().uiHandlers.navigatePath?.(dmHref(conversation.id)))
      .catch((error) => toastApiError(error, "Failed to open bot DM"))
      .finally(() => { openingBotRef.current = false })
  }
  const openThread = (channelId: string) => {
    if (props.onOpenThread) { props.onOpenThread(channelId); return }
    registry?.runtime.ui.actions.setCurrentChannelId(null)
    registry?.runtime.ui.get().uiHandlers.navigatePath?.(workThreadHref(channelId))
  }
  return <ActiveSessionsPopoverBodyView {...props} onOpenBot={openBot} onOpenThread={openThread} />
}

export function ActiveSessionsPopoverBody({ live = false, ...props }: ActiveSessionsPopoverBodyProps & { live?: boolean }) {
  return live ? <ActiveSessionsLivePopoverBody {...props} /> : <ActiveSessionsPopoverBodyView {...props} />
}
