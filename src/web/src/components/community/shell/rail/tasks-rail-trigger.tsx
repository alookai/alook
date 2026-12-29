"use client"

import { useCallback, useId, useState, type CSSProperties } from "react"
import { TASK_RAIL_GLYPH_CLASS } from "@/components/community/tasks/task-status-indicator"
import taskStyles from "@/components/community/tasks/message-task-pill.module.css"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"
import {
  countOpenBotTasks,
  isTaskBlockedByViewer,
  type BotTask,
} from "@/lib/community/models/bot-task"
import { RAIL_DOCK_TID } from "@/lib/community/rail/rail-dock-preference"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { RailMeterPopover } from "./active-sessions-rail-counter"

export type TasksRailGlyphState = "blocked-by-you" | "running" | "blocked" | "hold"

const MATRIX_SIZE = 7
const MATRIX_PITCH = 3.25
const MATRIX_DOT_R = 1.16
const MATRIX_URGENT_DOT_R = 1.2
const MATRIX_HALO_R = +(MATRIX_DOT_R * 1.44).toFixed(2)
const MATRIX_MORPH_HALO_R = +(MATRIX_DOT_R * 1.56).toFixed(2)
const MATRIX_DIM = +((MATRIX_SIZE - 1) * MATRIX_PITCH + MATRIX_DOT_R * 2).toFixed(2)
const MATRIX_CENTER = +(MATRIX_DIM / 2).toFixed(2)

const STATE_MATRICES: Readonly<Record<TasksRailGlyphState, readonly string[]>> = {
  "blocked-by-you": [
    "0011100",
    "0011100",
    "0011100",
    "0011100",
    "0000000",
    "0011100",
    "0011100",
  ],
  // Resting static fallback pattern (also used under prefers-reduced-motion)
  running: [
    "1111100",
    "0000000",
    "0111110",
    "0000000",
    "0011111",
    "0000000",
    "0111100",
  ],
  blocked: [
    "1111111",
    "0111110",
    "0011100",
    "0001000",
    "0010100",
    "0100010",
    "1111111",
  ],
  hold: [
    "0010100",
    "0010100",
    "0010100",
    "0010100",
    "0010100",
    "0010100",
    "0010100",
  ],
}

const RUNNING_ROWS = new Set([0, 2, 4, 6])
const RUNNING_WAVE_PERIOD_S = 7.5

const MATRIX_CELLS = Array.from({ length: MATRIX_SIZE * MATRIX_SIZE }, (_, index) => {
  const row = Math.floor(index / MATRIX_SIZE)
  const col = index % MATRIX_SIZE
  const waveFraction = ((0.6 + (row / 2) * 0.25 - col * 0.08) % 1 + 1) % 1
  const wavePhase = waveFraction * RUNNING_WAVE_PERIOD_S
  return {
    index,
    row,
    col,
    cx: +(col * MATRIX_PITCH + MATRIX_DOT_R).toFixed(2),
    cy: +(row * MATRIX_PITCH + MATRIX_DOT_R).toFixed(2),
    // Negative staggered delay so the 4-row emerald LED ticker sweeps left-to-right immediately on paint
    waveDelay: `${-wavePhase.toFixed(2)}s`,
  }
})

function isCellLit(state: TasksRailGlyphState, row: number, col: number): boolean {
  return STATE_MATRICES[state][row]?.[col] === "1"
}

const TASK_SKELETON_WIDTHS = ["w-36", "w-28", "w-32"] as const

function TasksPopoverSkeleton() {
  return (
    <SkeletonGroup
      role="status"
      aria-label="Bot tasks"
      aria-busy="true"
      className={cn(taskStyles.overviewFixedHeight, "flex flex-col overflow-hidden px-3 pt-3.5 pb-3")}
    >
      <div aria-hidden="true" className="flex min-h-5 items-center">
        <Skeleton className="h-4 w-14 rounded" />
      </div>
      <div aria-hidden="true" className="mt-2.5 flex justify-center">
        <Skeleton className="h-7 w-56 rounded-full" />
      </div>
      <div aria-hidden="true" className="mt-3 flex flex-col gap-2.5">
        {TASK_SKELETON_WIDTHS.map((width, index) => (
          <div key={index} className="flex items-start gap-2.5 px-2 py-2">
            <Skeleton className="size-8 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-2.5 w-24 rounded opacity-70" />
              <Skeleton className={cn("h-3.5 rounded", width)} />
              <Skeleton className="h-3 w-40 rounded opacity-75" />
            </div>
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
  size = 22,
  className,
}: {
  state: TasksRailGlyphState
  size?: number
  className?: string
}) {
  const glowId = useId()
  const [prevState, setPrevState] = useState<TasksRailGlyphState>(state)
  const [transition, setTransition] = useState<{ to: TasksRailGlyphState; seq: number } | null>(null)

  if (state !== prevState) {
    setPrevState(state)
    setTransition((prev) => ({ to: state, seq: (prev?.seq ?? 0) + 1 }))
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
        <radialGradient id={glowId} cx="50%" cy="46%" r="52%">
          <stop offset="0%" style={{ stopColor: "var(--tb-urgent-glow, var(--tb-dot-bg))", stopOpacity: 0.48 }} />
          <stop offset="56%" style={{ stopColor: "var(--tb-urgent-glow, var(--tb-dot-bg))", stopOpacity: 0.14 }} />
          <stop offset="100%" style={{ stopColor: "var(--tb-urgent-glow, var(--tb-dot-bg))", stopOpacity: 0 }} />
        </radialGradient>
      </defs>
      <circle
        data-glyph-backlight="blocked-by-you"
        data-active={isBlockedByYou ? "true" : "false"}
        cx={MATRIX_CENTER}
        cy={MATRIX_CENTER}
        r={+(MATRIX_DIM * 0.58).toFixed(2)}
        fill={`url(#${glowId})`}
      />

      {/* 49 persistent LED matrix cells: never unmounted across state transitions */}
      {MATRIX_CELLS.map((cell) => {
        const lit = isCellLit(state, cell.row, cell.col)
        const runningTrack = isRunning && RUNNING_ROWS.has(cell.row)
        const dotVisible = runningTrack || lit
        const cellStyle = { "--wave-delay": cell.waveDelay } as CSSProperties

        return (
          <g
            key={cell.index}
            data-glyph-cell={cell.index}
            data-glyph-lit={dotVisible ? "true" : "false"}
            style={cellStyle}
          >
            <circle
              data-glyph-halo={isBlockedByYou && lit ? "blocked-by-you" : runningTrack ? "running" : "off"}
              cx={cell.cx}
              cy={cell.cy}
              r={MATRIX_HALO_R}
              fill={isBlockedByYou ? "var(--tb-urgent-glow, var(--tb-dot-bg))" : litFill}
            />
            <circle
              data-glyph-dot={lit ? "primary" : runningTrack ? "wave" : "off"}
              data-glyph-wave={runningTrack ? "true" : undefined}
              data-glyph-tone={state}
              cx={cell.cx}
              cy={cell.cy}
              r={isBlockedByYou && lit ? MATRIX_URGENT_DOT_R : MATRIX_DOT_R}
              fill={litFill}
            />
          </g>
        )
      })}

      {/* Full-grid 7x7 phosphor fill matching DotMatrixNumeral's 620ms state transition */}
      {activeTransition && (
        <g key={activeTransition.seq} data-glyph-morph="true">
          {MATRIX_CELLS.map((cell) => {
            const lit = isCellLit(state, cell.row, cell.col)
            const dotR = isBlockedByYou && lit ? MATRIX_URGENT_DOT_R : MATRIX_DOT_R
            return lit ? (
              <g key={cell.index}>
                <circle data-dot-phase="halo" cx={cell.cx} cy={cell.cy} r={MATRIX_MORPH_HALO_R} fill={litFill} />
                <circle data-dot-phase="lit" cx={cell.cx} cy={cell.cy} r={dotR} fill={litFill} />
              </g>
            ) : (
              <circle
                key={cell.index}
                data-dot-phase="flash"
                cx={cell.cx}
                cy={cell.cy}
                r={MATRIX_DOT_R}
                fill={litFill}
              />
            )
          })}
        </g>
      )}
    </svg>
  )
}

export function resolveTasksRailGlyphState(
  tasks: readonly Pick<BotTask, "status" | "blockedBy">[],
  viewerUserId?: string | null,
): TasksRailGlyphState {
  let state: TasksRailGlyphState = "hold"
  for (const task of tasks) {
    if (task.status === "done") continue
    if (task.status === "blocked") {
      if (isTaskBlockedByViewer(task, viewerUserId)) return "blocked-by-you"
      if (state === "hold") state = "blocked"
    } else if (task.status === "running") {
      state = "running"
    }
  }
  return state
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
  const isPreview = useCommunityPreviewNavigation()
  const resolvedViewerId = viewerUserId !== undefined ? viewerUserId : contextViewerId
  const preload = useCallback(() => { void LazyBotTasksOverview.preload().catch(() => undefined) }, [])
  const openTimer = isPreview
    ? undefined
    : {
      key: "tasks_overview.open",
      surface: "tasks_card",
      target: (LazyBotTasksOverview.isLoaded() ? "warm" : "cold") as "warm" | "cold",
    }

  const openTasksCount = countOpenBotTasks(tasks)
  if (openTasksCount <= 0) return null

  const state = resolveTasksRailGlyphState(tasks, resolvedViewerId)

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
      openTimer={openTimer}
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
