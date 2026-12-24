"use client"

import { useCallback, useId, useState, type CSSProperties } from "react"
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

const MATRIX_SIZE = 5
const MATRIX_PITCH = 3.6
const MATRIX_DOT_R = 1.24
const MATRIX_GHOST_R = 0.92
const MATRIX_DIM = (MATRIX_SIZE - 1) * MATRIX_PITCH + MATRIX_DOT_R * 2
const MATRIX_CENTER = +(MATRIX_DIM / 2).toFixed(2)

const STATE_MATRICES: Readonly<Record<TasksRailGlyphState, readonly string[]>> = {
  "blocked-by-you": [
    "01110",
    "01110",
    "01110",
    "00000",
    "01110",
  ],
  blocked: [
    "11111",
    "01110",
    "00100",
    "01010",
    "11111",
  ],
  // Resting static fallback pattern (also used under prefers-reduced-motion)
  running: [
    "11110",
    "00000",
    "01110",
    "00000",
    "00111",
  ],
  hold: [
    "01010",
    "01010",
    "01010",
    "01010",
    "01010",
  ],
}

const RUNNING_ROWS = new Set([0, 2, 4])

const MATRIX_CELLS = Array.from({ length: MATRIX_SIZE * MATRIX_SIZE }, (_, index) => {
  const row = Math.floor(index / MATRIX_SIZE)
  const col = index % MATRIX_SIZE
  return {
    index,
    row,
    col,
    cx: +(col * MATRIX_PITCH + MATRIX_DOT_R).toFixed(2),
    cy: +(row * MATRIX_PITCH + MATRIX_DOT_R).toFixed(2),
    staggerDelay: `${(row + col) * 18}ms`,
    // Negative staggered delay so the 3-row emerald LED ticker sweeps left-to-right immediately on paint
    waveDelay: `${-((0.72 + (row / 2) * 0.42 - col * 0.14) % 1.4).toFixed(2)}s`,
  }
})

function isCellLit(state: TasksRailGlyphState, row: number, col: number): boolean {
  return STATE_MATRICES[state][row]?.[col] === "1"
}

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
  size = 18,
  className,
}: {
  state: TasksRailGlyphState
  size?: number
  className?: string
}) {
  const glowId = useId()
  const [prevState, setPrevState] = useState<TasksRailGlyphState>(state)
  const [transition, setTransition] = useState<{ from: TasksRailGlyphState; to: TasksRailGlyphState; seq: number } | null>(null)

  if (state !== prevState) {
    setPrevState(state)
    setTransition((prev) => ({ from: prevState, to: state, seq: (prev?.seq ?? 0) + 1 }))
  }

  const activeTransition = transition && transition.to === state ? transition : null
  const isBlockedByYou = state === "blocked-by-you"
  const isRunning = state === "running"
  const isHold = state === "hold"
  const litFill = isHold
    ? "currentColor"
    : isRunning
      ? "var(--status-online)"
      : isBlockedByYou
        ? "var(--tb-urgent-fill, var(--tb-dot-bg))"
        : "var(--tb-amber)"

  return (
    <svg
      data-slot="rail-tasks-glyph"
      data-tasks-state={state}
      data-transition-seq={activeTransition?.seq}
      width={size}
      height={size}
      viewBox={`0 0 ${MATRIX_DIM} ${MATRIX_DIM}`}
      aria-hidden="true"
      className={cn("block overflow-visible", TASK_RAIL_GLYPH_CLASS, className)}
    >
      <defs>
        <radialGradient id={glowId} cx="50%" cy="46%" r="54%">
          <stop offset="0%" style={{ stopColor: "var(--tb-urgent-glow, var(--tb-dot-bg))", stopOpacity: 0.58 }} />
          <stop offset="62%" style={{ stopColor: "var(--tb-urgent-glow, var(--tb-dot-bg))", stopOpacity: 0.18 }} />
          <stop offset="100%" style={{ stopColor: "var(--tb-urgent-glow, var(--tb-dot-bg))", stopOpacity: 0 }} />
        </radialGradient>
      </defs>
      <circle
        data-glyph-backlight="blocked-by-you"
        data-active={isBlockedByYou ? "true" : "false"}
        cx={MATRIX_CENTER}
        cy={MATRIX_CENTER}
        r={+(MATRIX_DIM * 0.72).toFixed(2)}
        fill={`url(#${glowId})`}
      />

      {/* 25 persistent LED matrix cells: never unmounted across state transitions */}
      {MATRIX_CELLS.map((cell) => {
        const lit = isCellLit(state, cell.row, cell.col)
        const runningTrack = isRunning && RUNNING_ROWS.has(cell.row)
        const dotVisible = runningTrack || lit
        const cellStyle = {
          "--led-delay": cell.staggerDelay,
          "--wave-delay": cell.waveDelay,
        } as CSSProperties

        return (
          <g
            key={cell.index}
            data-glyph-cell={cell.index}
            data-glyph-lit={dotVisible ? "true" : "false"}
            style={cellStyle}
          >
            <circle
              data-glyph-ghost="true"
              cx={cell.cx}
              cy={cell.cy}
              r={MATRIX_GHOST_R}
              fill="currentColor"
            />
            <circle
              data-glyph-halo={isBlockedByYou && lit ? "blocked-by-you" : runningTrack ? "running" : "off"}
              cx={cell.cx}
              cy={cell.cy}
              r={+(MATRIX_DOT_R * (isBlockedByYou ? 1.72 : 1.62)).toFixed(2)}
              fill={isBlockedByYou ? "var(--tb-urgent-glow, var(--tb-dot-bg))" : litFill}
            />
            <circle
              data-glyph-dot={lit ? "primary" : runningTrack ? "wave" : "off"}
              data-glyph-wave={runningTrack ? "true" : undefined}
              data-glyph-tone={state}
              cx={cell.cx}
              cy={cell.cy}
              r={isBlockedByYou && lit ? 1.36 : MATRIX_DOT_R}
              fill={litFill}
            />
          </g>
        )
      })}

      {/* Hardware phosphor morph flash layer matching DotMatrixNumeral's 620ms state ignition */}
      {activeTransition && (
        <g key={activeTransition.seq} data-glyph-morph="true">
          {MATRIX_CELLS.map((cell) => {
            const wasLit = isCellLit(activeTransition.from, cell.row, cell.col)
            const nowLit = isCellLit(state, cell.row, cell.col)
            if (wasLit === nowLit) return null
            const phase = nowLit ? "ignite" : "fade"
            return (
              <circle
                key={cell.index}
                data-glyph-morph-phase={phase}
                cx={cell.cx}
                cy={cell.cy}
                r={+(MATRIX_DOT_R * (nowLit ? 1.65 : 1.15)).toFixed(2)}
                fill={litFill}
                style={{ animationDelay: cell.staggerDelay }}
              />
            )
          })}
        </g>
      )}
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
      desktopWidthClass="w-80"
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
