"use client"

import { useCallback } from "react"
import { TASK_RAIL_GLYPH_CLASS } from "@/components/community/tasks/task-status-indicator"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import {
  countOpenBotTasks,
  isTaskBlockedByViewer,
  type BotTask,
} from "@/lib/community/models/bot-task"
import { RAIL_DOCK_TID } from "@/lib/community/rail/rail-dock-preference"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { RailMeterPopover } from "./active-sessions-rail-counter"

export type TasksRailGlyphState = "blocked-by-you" | "blocked" | "running" | "hold"

const TASK_SKELETON_WIDTHS = ["w-36", "w-28", "w-32"] as const

function TasksPopoverSkeleton() {
  return (
    <SkeletonGroup role="status" aria-label="Bot tasks" aria-busy="true" className="flex flex-col p-3">
      <div aria-hidden="true" className="flex min-h-7 items-center px-1">
        <Skeleton className="h-3.5 w-14 rounded" />
      </div>
      <div aria-hidden="true" className="mt-2 flex flex-col gap-2">
        {TASK_SKELETON_WIDTHS.map((width, index) => (
          <div key={index} className="space-y-1.5 rounded-xl px-2 py-2">
            <Skeleton className={cn("h-3.5 rounded", width)} />
            <Skeleton className="h-3 w-24 rounded opacity-70" />
          </div>
        ))}
      </div>
    </SkeletonGroup>
  )
}

const LazyBotTasksOverview = createPreloadableLazy(
  () => import("@/components/community/tasks/bot-tasks-overview").then((m) => m.BotTasksOverview),
  () => <TasksPopoverSkeleton />,
  { label: "bot tasks" },
)

export function TasksRailGlyph({
  state,
  size = 20,
  className,
}: {
  state: TasksRailGlyphState
  size?: number
  className?: string
}) {
  const isBlockedByYou = state === "blocked-by-you"
  const isBlocked = state === "blocked"
  const isRunning = state === "running"
  const isHold = state === "hold"
  const dotFill = isHold ? "currentColor" : isRunning ? "var(--status-online)" : "var(--tb-dot-bg)"

  return (
    <svg
      data-slot="rail-tasks-glyph"
      data-tasks-state={state}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      aria-hidden="true"
      className={cn("block overflow-visible", TASK_RAIL_GLYPH_CLASS, className)}
    >
      {isBlockedByYou && (
        <circle
          data-glyph-halo="blocked-by-you"
          cx="3.5"
          cy="4.5"
          r="3.4"
          fill={dotFill}
          opacity="0.3"
        />
      )}
      {isRunning && (
        <circle
          data-glyph-halo="running"
          cx="3.5"
          cy="4.5"
          r="3.0"
          fill={dotFill}
          opacity="0.22"
        />
      )}
      <circle
        data-glyph-dot="primary"
        cx="3.5"
        cy="4.5"
        r={isBlockedByYou ? 1.85 : isHold ? 1.55 : 1.7}
        fill={dotFill}
        opacity={isHold ? 0.55 : isBlocked ? 0.9 : 1}
      />
      <rect
        x="7.5"
        y="3.55"
        width="10.5"
        height="1.9"
        rx="0.95"
        fill="currentColor"
        opacity={isBlockedByYou ? 1 : isBlocked ? 0.88 : isRunning ? 0.82 : 0.62}
      />

      <circle cx="3.5" cy="10" r="1.35" fill="currentColor" opacity="0.46" />
      <rect x="7.5" y="9.05" width="8.5" height="1.9" rx="0.95" fill="currentColor" opacity="0.54" />

      <circle cx="3.5" cy="15.5" r="1.35" fill="currentColor" opacity="0.32" />
      <rect x="7.5" y="14.55" width="6.2" height="1.9" rx="0.95" fill="currentColor" opacity="0.38" />
    </svg>
  )
}

export function TasksRailTriggerView({
  tasks,
  onSelectTask,
  viewerUserId,
  initialOpen = false,
  popoverSuppressed = false,
  closeSignal = 0,
  onOpen,
}: {
  tasks: readonly BotTask[]
  onSelectTask?: (task: BotTask) => void
  viewerUserId?: string | null
  initialOpen?: boolean
  popoverSuppressed?: boolean
  closeSignal?: number
  onOpen?: () => void
}) {
  const contextViewerId = useOptionalCurrentUserId()
  const resolvedViewerId = viewerUserId !== undefined ? viewerUserId : contextViewerId
  const preload = useCallback(() => { void LazyBotTasksOverview.preload().catch(() => undefined) }, [])

  const openTasksCount = countOpenBotTasks(tasks)
  if (openTasksCount <= 0) return null

  let state: TasksRailGlyphState = "hold"
  for (const task of tasks) {
    if (task.status === "done") continue
    if (task.status === "blocked") {
      state = "blocked"
      if (isTaskBlockedByViewer(task, resolvedViewerId)) {
        state = "blocked-by-you"
        break
      }
    } else if (task.status === "running" && state === "hold") {
      state = "running"
    }
  }

  const triggerAriaLabel = state === "blocked-by-you"
    ? `${openTasksCount} open ${openTasksCount === 1 ? "task" : "tasks"}, waiting on you`
    : state === "blocked"
      ? `${openTasksCount} open ${openTasksCount === 1 ? "task" : "tasks"}, blocked`
      : state === "hold"
        ? `${openTasksCount} ${openTasksCount === 1 ? "task" : "tasks"} on hold`
        : `${openTasksCount} open ${openTasksCount === 1 ? "task" : "tasks"}`

  return (
    <RailMeterPopover
      total={openTasksCount}
      initialOpen={initialOpen}
      popoverSuppressed={popoverSuppressed}
      closeSignal={closeSignal}
      onOpen={onOpen}
      onPreload={preload}
      popoverTestId={RAIL_DOCK_TID.tasksPopover}
      popoverSlot="community-server-rail-tasks-popover"
      desktopWidthClass="w-86"
      renderTrigger={({ open, pinned, isMobile }) => (
        <button
          type="button"
          data-testid={RAIL_DOCK_TID.tasks}
          data-slot="community-server-rail-tasks"
          data-tasks-state={state}
          data-open={open ? "true" : undefined}
          data-pinned={pinned && !isMobile ? "true" : undefined}
          aria-label={triggerAriaLabel}
          onFocus={preload}
          className={cn(
            "relative grid size-11 shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0 transition-transform duration-150 hover:bg-sidebar-accent/70 active:scale-95 data-[open=true]:bg-sidebar-accent/70 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-9 sm:w-10",
            state === "blocked-by-you"
              ? "text-foreground"
              : "text-foreground/80 hover:text-foreground data-[open=true]:text-foreground",
          )}
        >
          <TasksRailGlyph state={state} />
        </button>
      )}
      renderBody={({ pinned, isMobile, close }) => (
        <LazyBotTasksOverview.Component
          loadControl={{ dismiss: close }}
          tasks={tasks}
          viewerUserId={resolvedViewerId}
          onSelectTask={(task) => {
            onSelectTask?.(task)
            close()
          }}
          showClose={pinned && !isMobile}
          onClose={close}
        />
      )}
    />
  )
}
