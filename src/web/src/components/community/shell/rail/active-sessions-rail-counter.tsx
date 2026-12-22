"use client"

import { useCallback, useId, type CSSProperties } from "react"
import { ClipboardCheck } from "@/components/icons/lucide"
import { countOpenBotTasks, type BotTask, type TaskOverviewGroupBy } from "@/components/community/tasks"
import type { ActiveSessionsComboCard } from "./active-sessions-popover-content"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { useActiveSessions, useActiveSessionsMeterInteraction, type ActiveSessionsDigitTransition } from "@/hooks/community/use-active-sessions"
import { useBotTasks } from "@/hooks/community/use-bot-tasks"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  formatActiveSessionsCount,
  resolveActiveSessionsAscent,
  resolveActiveSessionsComboBand,
  type ActiveSessionsComboBand,
  type ActiveSessionsHeatTier,
  type ActiveSessionsSnapshot,
} from "@/lib/community/rail/active-sessions-model"
import { tid } from "@/lib/community/testids"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"

const ACTIVE_SESSION_ROW_WIDTHS = ["w-28", "w-24", "w-32"] as const

function ActiveSessionsPopoverSkeleton() {
  return (
    <SkeletonGroup role="status" aria-label="Active sessions" aria-busy="true" className="flex flex-col p-2">
      <div aria-hidden="true" className="flex min-h-7 items-center px-2">
        <Skeleton className="h-3 w-12 rounded" />
      </div>
      <div aria-hidden="true" className="flex flex-col">
        {ACTIVE_SESSION_ROW_WIDTHS.map((width, index) => (
          <div key={index} className="flex items-center gap-3 px-2 py-2">
            <Skeleton className="size-8 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className={cn("h-3.5 rounded", width)} />
              <Skeleton className="h-3 w-20 rounded opacity-70" />
            </div>
          </div>
        ))}
      </div>
    </SkeletonGroup>
  )
}

const LazyPopoverBody = createPreloadableLazy(
  () => import("./active-sessions-popover-content").then((m) => m.ActiveSessionsPopoverBody),
  () => <ActiveSessionsPopoverSkeleton />,
  { label: "active sessions" },
)

const DOT_GLYPHS: Readonly<Record<string, string>> = {
  "0": "01110/10001/10001/10001/10001/10001/01110",
  "1": "010/110/010/010/010/010/111",
  "2": "01110/10001/00001/00110/01000/10000/11111",
  "3": "01110/10001/00001/00110/00001/10001/01110",
  "4": "00010/00110/01010/10010/11111/00010/00010",
  "5": "11111/10000/11110/00001/00001/10001/01110",
  "6": "01110/10000/11110/10001/10001/10001/01110",
  "7": "11111/00001/00010/00100/01000/01000/01000",
  "8": "01110/10001/10001/01110/10001/10001/01110",
  "9": "01110/10001/10001/01111/00001/00010/01100",
  "+": "000/000/010/111/010/000/000",
}

type SparkSpec = readonly [minTotal: number, count: number, durSec: number, risePx: number, alpha: string, baseRadius: number]

const SPARK_SPECS: readonly SparkSpec[] = [
  [20, 14, 1.05, -15.5, "1", 1.24],
  [18, 11, 1.22, -14, "0.98", 1.18],
  [15, 8, 1.44, -12.5, "0.95", 1.14],
  [12, 6, 1.72, -10.5, "0.92", 1.08],
  [9, 4, 2.04, -8.8, "0.88", 1.04],
  [8, 3, 2.32, -7.2, "0.84", 1.0],
  [6, 2, 2.62, -6.2, "0.8", 0.96],
  [4, 1, 3.05, -5.2, "0.76", 0.92],
] as const

type SparkAnchor = readonly [wf: number, ox: number, yf: number, rMul: number, dx: number, riseMul: number, phase: number, durMul: number, tone: 0 | 1 | 2]

const SPARK_POOL: readonly SparkAnchor[] = [
  [1, 2.8, 0.84, 0.98, 1.0, 0.88, -0.32, 1.0, 1],
  [0, -2.8, 0.86, 0.96, -1.1, 0.94, -0.54, 1.08, 1],
  [0.74, 1.4, 0.62, 0.88, 0.8, 1.0, -0.22, 0.92, 2],
  [0.24, -1.4, 0.56, 1.04, -0.9, 1.04, -0.66, 1.12, 1],
  [0, -4.2, 0.42, 0.82, -1.5, 0.98, -0.4, 0.88, 1],
  [1, 4.2, 0.46, 1.06, 1.5, 1.04, -0.76, 1.16, 2],
  [0.52, 0.2, -1.6, 1.1, 0.3, 1.12, -0.28, 0.86, 2],
  [0.14, -2.0, 0.94, 0.78, -1.3, 0.86, -0.58, 1.1, 1],
  [1, 4.8, 0.16, 0.84, 1.6, 1.04, -0.18, 0.9, 2],
  [0.86, 1.6, 0.94, 0.76, 1.3, 0.88, -0.46, 1.14, 1],
  [0, -4.8, 0.18, 1.02, -1.6, 1.1, -0.7, 0.84, 2],
  [0.32, -0.4, -2.4, 0.86, -0.6, 1.14, -0.36, 1.04, 2],
  [0.68, 0.6, -2.0, 0.72, 0.7, 1.16, -0.62, 0.94, 0],
  [0.5, 0, 0.96, 0.88, -0.3, 0.92, -0.12, 1.06, 1],
]

const BAND_GRADIENT_STOPS: Readonly<Record<string, readonly [string, string][]>> = {
  ignition: [["0%", "var(--dot-g0, currentColor)"], ["22%", "var(--dot-g1, currentColor)"], ["42%", "var(--dot-g2, currentColor)"], ["100%", "var(--dot-g3, currentColor)"]],
  solar: [["0%", "var(--dot-g0, currentColor)"], ["34%", "var(--dot-g1, currentColor)"], ["64%", "var(--dot-g2, currentColor)"], ["100%", "var(--dot-g3, currentColor)"]],
  surge: [["0%", "var(--dot-g0, currentColor)"], ["24%", "var(--dot-g1, currentColor)"], ["50%", "var(--dot-g2, currentColor)"], ["76%", "var(--dot-g3, currentColor)"], ["100%", "var(--dot-g4, currentColor)"]],
  supercharge: [["0%", "var(--dot-g0, currentColor)"], ["28%", "var(--dot-g1, currentColor)"], ["60%", "var(--dot-g2, currentColor)"], ["82%", "var(--dot-g3, currentColor)"], ["100%", "var(--dot-g4, currentColor)"]],
  liftoff: [["0%", "var(--dot-g0, currentColor)"], ["22%", "var(--dot-g1, currentColor)"], ["48%", "var(--dot-g2, currentColor)"], ["74%", "var(--dot-g3, currentColor)"], ["100%", "var(--dot-g4, currentColor)"]],
}

function DotMatrixNumeral({ text, total, tier, band, ascent, sparkSpec, transition }: {
  text: string
  total: number
  tier: ActiveSessionsHeatTier
  band: ActiveSessionsComboBand
  ascent: number
  sparkSpec: SparkSpec | undefined
  transition: ActiveSessionsDigitTransition | null
}) {
  const gradId = useId()
  const isCap = text.length >= 3
  const pitch = isCap ? 2.25 : text.length === 2 ? 2.75 : 3.25
  const r = (isCap ? 0.86 : text.length === 2 ? 1.06 : 1.24) * (1 + ascent * 0.11)
  const gap = isCap ? 1 : 1.25
  const useGrad = tier === "astral" || tier === "liftoff"
  const dotFill = useGrad ? `url(#${gradId})` : "currentColor"
  const activeTransition = transition && transition.to === text ? transition : null
  const prevChars = activeTransition ? [...activeTransition.from] : null
  const nextChars = [...text]
  const charShift = prevChars ? nextChars.length - prevChars.length : 0
  const dots: Array<{ key: string; cx: number; cy: number; phase: "keep" | "lit" | "flash" }> = []
  let colOffset = 0

  for (const [i, ch] of nextChars.entries()) {
    const rows = DOT_GLYPHS[ch]?.split("/")
    if (!rows) continue
    const isChanging = Boolean(activeTransition && prevChars?.[i - charShift] !== ch)
    rows.forEach((row, ry) => {
      for (let cx = 0; cx < row.length; cx++) {
        const isOn = row[cx] === "1"
        if (!isChanging && !isOn) continue
        dots.push({ key: `${i}-${ry}-${cx}`, cx: (colOffset + cx) * pitch + r, cy: ry * pitch + r, phase: !isChanging ? "keep" : isOn ? "lit" : "flash" })
      }
    })
    colOffset += (rows[0]?.length ?? 0) + (i < nextChars.length - 1 ? gap : 0)
  }

  const width = (Math.max(1, colOffset) - 1) * pitch + r * 2
  const height = 6 * pitch + r * 2
  const sparkCount = sparkSpec?.[1] ?? 0
  const baseDur = sparkSpec?.[2] ?? 2.2
  const baseRise = sparkSpec?.[3] ?? -7
  const baseRadius = sparkSpec?.[5] ?? 0.9
  const sparks = sparkCount > 0 ? SPARK_POOL.slice(0, sparkCount) : []

  return (
    <svg
      data-slot="active-sessions-dot-matrix"
      data-heat-tier={tier}
      data-combo-band={band}
      data-energized={total >= 6 && total <= 8 ? "true" : undefined}
      data-ascent={useGrad ? ascent.toFixed(2) : undefined}
      data-transition-direction={activeTransition?.direction}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      className="block overflow-visible"
    >
      {useGrad && (
        <defs>
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="0" y1={height} x2="0" y2="0">
            {(BAND_GRADIENT_STOPS[band] ?? BAND_GRADIENT_STOPS.ignition!).map(([offset, stopColor]) => (
              <stop key={offset} offset={offset} style={{ stopColor }} />
            ))}
          </linearGradient>
        </defs>
      )}
      <g key={activeTransition?.seq ?? 0}>
        {dots.map((d) =>
          d.phase === "lit" ? (
            <g key={d.key}>
              <circle data-dot-phase="halo" cx={d.cx} cy={d.cy} r={r * 1.56} fill={dotFill} />
              <circle data-dot-phase="lit" cx={d.cx} cy={d.cy} r={r} fill={dotFill} />
            </g>
          ) : (
            <circle key={d.key} data-dot-phase={d.phase} cx={d.cx} cy={d.cy} r={r} fill={dotFill} />
          ),
        )}
      </g>
      {sparks.map(([wf, ox, yf, rMul, dx, riseMul, phase, durMul, tone], idx) => {
        const dur = +(baseDur * durMul).toFixed(2)
        const sparkStyle = {
          "--spark-dur": `${dur}s`,
          "--spark-delay": `${+(dur * phase).toFixed(2)}s`,
          "--spark-dx": `${dx}px`,
          "--spark-rise": `${+(baseRise * riseMul).toFixed(1)}px`,
        } as CSSProperties
        const sparkFill = tone === 1
          ? "var(--dot-spark-hot, currentColor)"
          : tone === 2
            ? "var(--dot-spark-crown, currentColor)"
            : dotFill
        return (
          <circle
            key={idx}
            data-dot-spark=""
            cx={width * wf + ox}
            cy={yf < 0 ? yf : height * yf}
            r={+(baseRadius * rMul).toFixed(2)}
            fill={sparkFill}
            style={sparkStyle}
          />
        )
      })}
    </svg>
  )
}

export function ActiveSessionsRailCounterView({
  snapshot,
  initialOpen = false,
  live = false,
  onOpenBot,
  onOpenThread,
  tasks,
  initialCard,
  initialGroupBy,
  initialFilterOpen = false,
  selectedTaskId,
  onSelectTask,
}: {
  snapshot: ActiveSessionsSnapshot
  initialOpen?: boolean
  live?: boolean
  onOpenBot?: (botId: string) => void
  onOpenThread?: (channelId: string) => void
  tasks?: readonly BotTask[]
  initialCard?: ActiveSessionsComboCard
  initialGroupBy?: TaskOverviewGroupBy
  initialFilterOpen?: boolean
  selectedTaskId?: string | null
  onSelectTask?: (task: BotTask) => void
}) {
  const isMobile = useIsMobile()
  const hoverCapable = useHoverCapable()
  const { open, pinned, transition, close, handlePointerEnter, handlePointerLeave, handleOpenChange } = useActiveSessionsMeterInteraction({
    total: snapshot.total, enableHover: hoverCapable && !isMobile, persistWhenPinned: !isMobile, initialOpen,
  })

  const hasTasks = Boolean(tasks && tasks.length > 0)
  const openTasksCount = hasTasks ? countOpenBotTasks(tasks) : 0
  const hasRunning = snapshot.total > 0
  const isStacked = hasRunning && hasTasks

  if (!hasRunning && openTasksCount <= 0) return null

  const displayCount = hasRunning ? formatActiveSessionsCount(snapshot.total) : null
  const ascent = hasRunning ? resolveActiveSessionsAscent(snapshot.total) : 0
  const band = hasRunning ? resolveActiveSessionsComboBand(snapshot.total) : undefined
  const spark = hasRunning ? SPARK_SPECS.find(([min]) => snapshot.total >= min) : undefined
  const motionStyle: CSSProperties | undefined = spark ? ({ "--spark-alpha": spark[4] } as CSSProperties) : undefined
  const preload = () => { void LazyPopoverBody.preload().catch(() => undefined) }
  const triggerAriaLabel = hasRunning
    ? `${displayCount} running`
    : `${openTasksCount} open ${openTasksCount === 1 ? "task" : "tasks"}`

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={false} dismissOutside={isMobile}>
      <div className="relative flex w-full justify-center" onPointerEnter={(e) => { if (e.pointerType !== "touch") { preload(); handlePointerEnter(e) } }} onPointerLeave={handlePointerLeave}>
        <PopoverTrigger
          render={(
            <button
              type="button"
              data-testid={tid.serverRailActiveSessions}
              data-slot="community-server-rail-active-sessions"
              data-heat-tier={hasRunning ? snapshot.tier : undefined}
              data-combo-band={band}
              data-idle-tasks={!hasRunning ? "true" : undefined}
              data-open={open ? "true" : undefined}
              data-pinned={pinned && !isMobile ? "true" : undefined}
              aria-label={triggerAriaLabel}
              onFocus={preload}
              className="relative grid size-11 shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0 transition-colors duration-150 hover:bg-sidebar-accent/70 data-[open=true]:bg-sidebar-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-10"
            >
              {hasRunning && displayCount && band ? (
                <span
                  data-slot="community-server-rail-active-sessions-value"
                  data-heat-tier={snapshot.tier}
                  data-energized={snapshot.total >= 6 && snapshot.total <= 8 ? "true" : undefined}
                  aria-hidden="true"
                  style={motionStyle}
                  className={cn("relative inline-flex items-center justify-center leading-none select-none", snapshot.tier === "warm" ? "text-foreground/75" : "text-primary")}
                >
                  <DotMatrixNumeral text={displayCount} total={snapshot.total} tier={snapshot.tier} band={band} ascent={ascent} sparkSpec={spark} transition={transition} />
                </span>
              ) : (
                <span
                  data-slot="community-server-rail-active-sessions-value"
                  data-idle-tasks="true"
                  aria-hidden="true"
                  className="relative inline-flex items-center justify-center leading-none text-muted-foreground select-none"
                >
                  <ClipboardCheck className="size-4.5" strokeWidth={1.9} />
                </span>
              )}
            </button>
          )}
        />
      </div>

      <PopoverContent
        side={isMobile ? "top" : "right"}
        align={isMobile ? "start" : "end"}
        alignOffset={isMobile ? 6 : undefined}
        sideOffset={10}
        initialFocus={pinned ? (openType) => openType === "keyboard" : false}
        finalFocus={false}
        data-testid={tid.serverRailActiveSessionsPopover}
        data-slot="community-server-rail-active-sessions-popover"
        data-combo-stacked={isStacked ? "true" : undefined}
        data-pinned={pinned && !isMobile ? "true" : undefined}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        className={isStacked
          ? (isMobile
              ? "w-[calc(100vw-1.5rem)] max-w-96 overflow-visible border-0 bg-transparent p-0 shadow-none"
              : "w-92 overflow-visible border-0 bg-transparent p-0 shadow-none")
          : (isMobile
              ? "flex max-h-[min(32rem,calc(100dvh-7.5rem))] w-[calc(100vw-1.5rem)] max-w-96 flex-col overflow-hidden p-0"
              : cn("flex max-h-[min(34rem,calc(100dvh-7.5rem))] flex-col overflow-hidden p-0", hasTasks ? "w-86" : "w-80"))}
      >
        {open && (
          <LazyPopoverBody.Component
            loadControl={{ dismiss: close }}
            snapshot={snapshot}
            live={live}
            showClose={pinned && !isMobile}
            onClose={close}
            onOpenBot={onOpenBot}
            onOpenThread={onOpenThread}
            tasks={tasks}
            initialCard={initialCard}
            initialGroupBy={initialGroupBy}
            initialFilterOpen={initialFilterOpen}
            selectedTaskId={selectedTaskId}
            onSelectTask={onSelectTask}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

export function ActiveSessionsRailCounter({ isWorkThreadsRoute = false }: { isWorkThreadsRoute?: boolean }) {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const registry = useOptionalCommunityDbRegistry()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const snapshot = useActiveSessions({ enabled, isWorkThreadsRoute })
  const { tasks } = useBotTasks({ enabled })
  const openTasksCount = countOpenBotTasks(tasks)
  const handleSelectTask = useCallback((task: BotTask) => {
    registry?.runtime.ui.actions.setActiveTaskMessageId(task.messageId)
  }, [registry])
  return enabled && (snapshot.total > 0 || openTasksCount > 0)
    ? (
        <ActiveSessionsRailCounterView
          snapshot={snapshot}
          live
          tasks={tasks.length > 0 ? tasks : undefined}
          onSelectTask={handleSelectTask}
        />
      )
    : null
}
