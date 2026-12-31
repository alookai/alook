"use client"

import { useCallback, useId, useMemo, useRef, type CSSProperties, type ReactElement, type ReactNode } from "react"
import {
  community_shell_rail_active_running_aria,
} from "#paraglide/messages/community_shell_rail_active_running_aria"
import {
  community_shell_rail_active_sessions_aria,
} from "#paraglide/messages/community_shell_rail_active_sessions_aria"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { useActiveSessions, useActiveSessionsMeterInteraction, type ActiveSessionsDigitTransition } from "@/hooks/community/use-active-sessions"
import { useAnalyticsOpenTimer } from "@/hooks/community/use-analytics-timer"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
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
    <SkeletonGroup
      role="status"
      aria-label={community_shell_rail_active_sessions_aria()}
      aria-busy="true"
      className="flex flex-col p-2"
    >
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

export type RailMeterRenderState = {
  open: boolean
  pinned: boolean
  isMobile: boolean
  transition: ActiveSessionsDigitTransition | null
  close: () => void
  preload: () => void
}

export function RailMeterPopover({
  total,
  initialOpen = false,
  popoverSuppressed = false,
  closeSignal = 0,
  externalOpen = false,
  onOpen,
  onExternalClose,
  openTimer,
  onPreload,
  popoverTestId,
  popoverSlot,
  desktopWidthClass,
  renderTrigger,
  renderBody,
}: {
  total: number
  initialOpen?: boolean
  popoverSuppressed?: boolean
  closeSignal?: number
  externalOpen?: boolean
  onOpen?: () => void
  onExternalClose?: () => void
  openTimer?: { key: string; surface: string; target: "warm" | "cold" }
  onPreload: () => void
  popoverTestId: string
  popoverSlot: string
  desktopWidthClass: string
  renderTrigger: (state: RailMeterRenderState) => ReactElement
  renderBody: (state: RailMeterRenderState) => ReactNode
}) {
  const isMobile = useIsMobile()
  const hoverCapable = useHoverCapable()
  const triggerWrapRef = useRef<HTMLDivElement | null>(null)
  const anchorRectRef = useRef<DOMRect | null>(null)
  const captureDesktopAnchorRect = useCallback(() => {
    if (isMobile) return
    const triggerEl = triggerWrapRef.current?.firstElementChild ?? triggerWrapRef.current
    if (triggerEl) anchorRectRef.current = triggerEl.getBoundingClientRect()
  }, [isMobile])
  const desktopAnchor = useMemo(
    () => ({
      getBoundingClientRect: () =>
        anchorRectRef.current
        ?? (triggerWrapRef.current?.firstElementChild ?? triggerWrapRef.current)?.getBoundingClientRect()
        ?? new DOMRect(0, 0, 0, 0),
    }),
    [],
  )
  const {
    open,
    pinned,
    transition,
    close,
    handlePointerEnter,
    handlePointerLeave,
    handleOpenChange,
  } = useActiveSessionsMeterInteraction({
    total,
    enableHover: hoverCapable && !isMobile,
    persistWhenPinned: !isMobile,
    initialOpen,
    closeSignal,
    externalOpen,
    onOpen,
    onExternalClose,
  })
  const effectiveOpen = open && !popoverSuppressed
  useAnalyticsOpenTimer(openTimer?.key ?? "", effectiveOpen, Boolean(openTimer))

  const startOpenTimer = useCallback(() => {
    if (!openTimer || effectiveOpen) return
    startAnalyticsTimer(openTimer.key, openTimer.key, {
      surface: openTimer.surface,
      target: openTimer.target,
    })
  }, [effectiveOpen, openTimer])

  const handlePopoverOpenChange = useCallback((nextOpen: boolean, details?: { reason?: string; cancel?: () => void }) => {
    if (popoverSuppressed && nextOpen) {
      details?.cancel?.()
      return
    }
    if (nextOpen) {
      if (!anchorRectRef.current) captureDesktopAnchorRect()
      startOpenTimer()
    } else {
      anchorRectRef.current = null
    }
    handleOpenChange(nextOpen, details)
  }, [captureDesktopAnchorRect, handleOpenChange, popoverSuppressed, startOpenTimer])

  const state: RailMeterRenderState = {
    open: effectiveOpen,
    pinned,
    isMobile,
    transition,
    close,
    preload: onPreload,
  }

  return (
    <Popover open={effectiveOpen} onOpenChange={handlePopoverOpenChange} modal={false} dismissOutside={isMobile}>
      <div
        ref={triggerWrapRef}
        className="relative flex w-full justify-center"
        onPointerDown={captureDesktopAnchorRect}
        onPointerEnter={(e) => {
          if (!popoverSuppressed && e.pointerType !== "touch") {
            captureDesktopAnchorRect()
            onPreload()
            if (hoverCapable && !isMobile) startOpenTimer()
            handlePointerEnter(e)
          }
        }}
        onPointerLeave={handlePointerLeave}
      >
        <PopoverTrigger render={renderTrigger(state)} />
      </div>

      <PopoverContent
        anchor={isMobile ? undefined : desktopAnchor}
        disableAnchorTracking={!isMobile}
        side={isMobile ? "top" : "right"}
        align={isMobile ? "start" : "end"}
        sideOffset={isMobile ? 8 : 10}
        collisionPadding={isMobile ? 8 : undefined}
        collisionAvoidance={isMobile ? { side: "shift", align: "shift", fallbackAxisSide: "none" } : undefined}
        positionMethod={isMobile ? "fixed" : undefined}
        initialFocus={pinned ? (openType) => openType === "keyboard" : false}
        finalFocus={false}
        data-testid={popoverTestId}
        data-slot={popoverSlot}
        data-pinned={pinned && !isMobile ? "true" : undefined}
        onPointerEnter={(e) => { if (!popoverSuppressed) handlePointerEnter(e) }}
        onPointerLeave={handlePointerLeave}
        className={isMobile
          ? "flex max-h-[min(32rem,calc(100dvh-7.5rem))] w-[calc(var(--app-safe-width,100vw)-1rem)] max-w-96 flex-col overflow-hidden p-0"
          : cn("flex max-h-[min(34rem,calc(100dvh-7.5rem))] flex-col overflow-hidden p-0", desktopWidthClass)}
      >
        {effectiveOpen && renderBody(state)}
      </PopoverContent>
    </Popover>
  )
}

export function ActiveSessionsRailCounterView({
  snapshot,
  initialOpen = false,
  live = false,
  popoverSuppressed = false,
  closeSignal = 0,
  onOpen,
  onOpenBot,
}: {
  snapshot: ActiveSessionsSnapshot
  initialOpen?: boolean
  live?: boolean
  popoverSuppressed?: boolean
  closeSignal?: number
  onOpen?: () => void
  onOpenBot?: (botId: string) => void
}) {
  const preload = useCallback(() => { void LazyPopoverBody.preload().catch(() => undefined) }, [])

  if (snapshot.total <= 0) return null

  const displayCount = formatActiveSessionsCount(snapshot.total)
  const ascent = resolveActiveSessionsAscent(snapshot.total)
  const band = resolveActiveSessionsComboBand(snapshot.total)
  const spark = SPARK_SPECS.find(([min]) => snapshot.total >= min)
  const motionStyle: CSSProperties | undefined = spark ? ({ "--spark-alpha": spark[4] } as CSSProperties) : undefined

  return (
    <RailMeterPopover
      total={snapshot.total}
      initialOpen={initialOpen}
      popoverSuppressed={popoverSuppressed}
      closeSignal={closeSignal}
      onOpen={onOpen}
      onPreload={preload}
      popoverTestId={tid.serverRailActiveSessionsPopover}
      popoverSlot="community-server-rail-active-sessions-popover"
      desktopWidthClass="w-80"
      renderTrigger={({ open, pinned, isMobile, transition }) => (
        <button
          type="button"
          data-testid={tid.serverRailActiveSessions}
          data-slot="community-server-rail-active-sessions"
          data-heat-tier={snapshot.tier}
          data-combo-band={band}
          data-open={open ? "true" : undefined}
          data-pinned={pinned && !isMobile ? "true" : undefined}
          aria-label={community_shell_rail_active_running_aria({ count: displayCount })}
          onFocus={preload}
          className="relative grid size-11 shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0 transition-transform duration-150 hover:bg-sidebar-accent/70 active:scale-95 data-[open=true]:bg-sidebar-accent/70 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-9 sm:w-10"
        >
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
        </button>
      )}
      renderBody={({ pinned, isMobile, close }) => (
        <LazyPopoverBody.Component
          loadControl={{ dismiss: close }}
          snapshot={snapshot}
          live={live}
          showClose={pinned && !isMobile}
          onClose={close}
          onOpenBot={onOpenBot}
        />
      )}
    />
  )
}

export function ActiveSessionsRailCounter() {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const registry = useOptionalCommunityDbRegistry()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const snapshot = useActiveSessions({ enabled })
  return enabled && snapshot.total > 0
    ? <ActiveSessionsRailCounterView snapshot={snapshot} live />
    : null
}
