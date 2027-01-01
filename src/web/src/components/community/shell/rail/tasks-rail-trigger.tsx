"use client"

import { memo, useCallback, useId, useState, type CSSProperties } from "react"
import * as msg from "#paraglide/messages"
import { community_bots_tasks_scroll_aria } from "#paraglide/messages/community_bots_tasks_scroll_aria"
import { errors_lazy_target_bot_tasks } from "#paraglide/messages/errors_lazy_target_bot_tasks"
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
const RUNNING_ROW_INDICES = [0, 2, 4, 6] as const
const RUNNING_WAVE_PERIOD_S = 7.5
const RUNNING_SWEEP_WIDTH = +(MATRIX_DIM * 1.45).toFixed(2)
const RUNNING_ROW_BARS = RUNNING_ROW_INDICES.map((row) => {
  const waveFraction = ((0.6 + (row / 2) * 0.25) % 1 + 1) % 1
  const wavePhase = waveFraction * RUNNING_WAVE_PERIOD_S
  return {
    row,
    y: +(row * MATRIX_PITCH - 0.5).toFixed(2),
    height: +(MATRIX_HALO_R * 2 + 1).toFixed(2),
    style: { "--wave-delay": `${-wavePhase.toFixed(2)}s` } as CSSProperties,
  }
})

const MATRIX_CELLS = Array.from({ length: MATRIX_SIZE * MATRIX_SIZE }, (_, index) => {
  const row = Math.floor(index / MATRIX_SIZE)
  const col = index % MATRIX_SIZE
  return {
    index,
    row,
    col,
    cx: +(col * MATRIX_PITCH + MATRIX_DOT_R).toFixed(2),
    cy: +(row * MATRIX_PITCH + MATRIX_DOT_R).toFixed(2),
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
      aria-label={community_bots_tasks_scroll_aria()}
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
  { stage: "bot tasks", displayLabel: errors_lazy_target_bot_tasks },
)

export const TasksRailGlyph = memo(function TasksRailGlyph({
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
  const sweepGradId = `${glowId}-sg`
  const sweepMaskId = `${glowId}-sm`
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
      style={{ contain: "layout style" }}
      className={cn("block overflow-visible", TASK_RAIL_GLYPH_CLASS, className)}
    >
      <defs>
        {isBlockedByYou && (
          <radialGradient id={glowId} cx="50%" cy="46%" r="52%">
            <stop offset="0%" style={{ stopColor: "var(--tb-urgent-glow, var(--tb-dot-bg))", stopOpacity: 0.48 }} />
            <stop offset="56%" style={{ stopColor: "var(--tb-urgent-glow, var(--tb-dot-bg))", stopOpacity: 0.14 }} />
            <stop offset="100%" style={{ stopColor: "var(--tb-urgent-glow, var(--tb-dot-bg))", stopOpacity: 0 }} />
          </radialGradient>
        )}
        {isRunning && (
          <>
            <linearGradient id={sweepGradId} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="var(--tb-mask-white, white)" stopOpacity="0" />
              <stop offset="50%" stopColor="var(--tb-mask-white, white)" stopOpacity="1" />
              <stop offset="100%" stopColor="var(--tb-mask-white, white)" stopOpacity="0" />
            </linearGradient>
            <mask
              id={sweepMaskId}
              maskUnits="userSpaceOnUse"
              x={-2}
              y={-2}
              width={MATRIX_DIM + 4}
              height={MATRIX_DIM + 4}
              style={{ maskType: "alpha" }}
            >
              <rect
                x={-2}
                y={-2}
                width={MATRIX_DIM + 4}
                height={MATRIX_DIM + 4}
                fill="var(--tb-mask-white, white)"
                fillOpacity="0.12"
              />
              {RUNNING_ROW_BARS.map((bar) => (
                <rect
                  key={bar.row}
                  data-glyph-sweep-bar={bar.row}
                  x={-RUNNING_SWEEP_WIDTH}
                  y={bar.y}
                  width={RUNNING_SWEEP_WIDTH}
                  height={bar.height}
                  fill={`url(#${sweepGradId})`}
                  style={bar.style}
                />
              ))}
            </mask>
          </>
        )}
      </defs>
      <circle
        data-glyph-backlight="blocked-by-you"
        data-active={isBlockedByYou ? "true" : "false"}
        cx={MATRIX_CENTER}
        cy={MATRIX_CENTER}
        r={+(MATRIX_DIM * 0.58).toFixed(2)}
        fill={isBlockedByYou ? `url(#${glowId})` : "none"}
      />

      {/* 49 persistent LED matrix cells: never unmounted across state transitions; omit invisible off-cell circles */}
      <g data-glyph-cells-layer="" mask={isRunning ? `url(#${sweepMaskId})` : undefined}>
        {MATRIX_CELLS.map((cell) => {
          const lit = isCellLit(state, cell.row, cell.col)
          const runningTrack = isRunning && RUNNING_ROWS.has(cell.row)
          const dotVisible = runningTrack || lit
          const showHalo = (isBlockedByYou && lit) || runningTrack

          return (
            <g
              key={cell.index}
              data-glyph-cell={cell.index}
              data-glyph-lit={dotVisible ? "true" : "false"}
            >
              {showHalo && (
                <circle
                  data-glyph-halo={isBlockedByYou && lit ? "blocked-by-you" : "running"}
                  cx={cell.cx}
                  cy={cell.cy}
                  r={MATRIX_HALO_R}
                  fill={isBlockedByYou ? "var(--tb-urgent-glow, var(--tb-dot-bg))" : litFill}
                />
              )}
              {dotVisible && (
                <circle
                  data-glyph-dot={lit ? "primary" : "wave"}
                  data-glyph-wave={runningTrack ? "true" : undefined}
                  data-glyph-tone={state}
                  cx={cell.cx}
                  cy={cell.cy}
                  r={isBlockedByYou && lit ? MATRIX_URGENT_DOT_R : MATRIX_DOT_R}
                  fill={litFill}
                />
              )}
            </g>
          )
        })}
      </g>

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
})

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
  externalOpen = false,
  onOpen,
  onExternalClose,
}: {
  tasks: readonly BotTask[]
  onSelectTask?: (task: BotTask) => void
  viewerUserId?: string | null
  initialOpen?: boolean
  popoverSuppressed?: boolean
  closeSignal?: number
  externalOpen?: boolean
  onOpen?: () => void
  onExternalClose?: () => void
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
  if (openTasksCount <= 0 && !externalOpen) return null

  const state = resolveTasksRailGlyphState(tasks, resolvedViewerId)

  const triggerAriaLabel = openTasksCount <= 0
    ? msg.community_shell_rail_tasks_open_zero()
    : state === "blocked-by-you"
      ? (openTasksCount === 1
        ? msg.community_shell_rail_tasks_waiting_one()
        : msg.community_shell_rail_tasks_waiting_many({ count: openTasksCount }))
      : state === "blocked"
        ? (openTasksCount === 1
          ? msg.community_shell_rail_tasks_blocked_one()
          : msg.community_shell_rail_tasks_blocked_many({ count: openTasksCount }))
        : state === "hold"
          ? (openTasksCount === 1
            ? msg.community_shell_rail_tasks_hold_one()
            : msg.community_shell_rail_tasks_hold_many({ count: openTasksCount }))
          : (openTasksCount === 1
            ? msg.community_shell_rail_tasks_open_one()
            : msg.community_shell_rail_tasks_open_many({ count: openTasksCount }))

  return (
    <RailMeterPopover
      total={openTasksCount}
      initialOpen={initialOpen}
      popoverSuppressed={popoverSuppressed}
      closeSignal={closeSignal}
      externalOpen={externalOpen}
      onOpen={onOpen}
      onExternalClose={onExternalClose}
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
            "relative grid size-11 shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0",
            "text-foreground transition-transform duration-150 hover:bg-sidebar-accent/70 active:scale-95",
            "data-[open=true]:bg-sidebar-accent/70 motion-reduce:transition-none",
            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-9 sm:w-10",
          )}
        >
          <span data-slot="rail-tasks-glyph-frame" className="inline-flex">
            <TasksRailGlyph state={state} />
          </span>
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
