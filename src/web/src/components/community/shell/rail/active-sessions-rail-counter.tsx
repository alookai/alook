"use client"

import { Suspense, useId, type CSSProperties } from "react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useActiveSessions, useActiveSessionsMeterInteraction, type ActiveSessionsDigitTransition } from "@/hooks/community/use-active-sessions"
import { useInboxOutsideDismiss } from "@/hooks/community/use-inbox-outside-dismiss"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { formatActiveSessionsCount, resolveActiveSessionsAscent, type ActiveSessionsHeatTier, type ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { tid } from "@/lib/community/testids"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"

const LazyPopoverBody = createPreloadableLazy(() => import("./active-sessions-popover-content").then((m) => m.ActiveSessionsPopoverBody))
const ACTIVE_SESSIONS_OUTSIDE_DISMISS_EXEMPT_SELECTOR = `[data-testid="${tid.serverRailActiveSessionsPopover}"], [data-testid="${tid.serverRailActiveSessions}"]`

function isActiveSessionsOutsideDismissExempt(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  return !el || Boolean(el.closest(ACTIVE_SESSIONS_OUTSIDE_DISMISS_EXEMPT_SELECTOR))
}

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

const SPARK_SPECS = [
  [20, 4, "1.25s", "-12px", "1", 1.05],
  [19, 4, "1.4s", "-11px", "0.94", 1.05],
  [16, 3, "1.7s", "-9px", "0.86", 0.96],
  [13, 2, "2.2s", "-7px", "0.74", 0.86],
  [10, 1, "2.8s", "-5px", "0.58", 0.86],
  [6, 1, "3.4s", "-4.5px", "0.48", 0.78],
] as const

const SPARK_POSITIONS: ReadonlyArray<ReadonlyArray<readonly [number, number, number, string]>> = [
  [],
  [[1, 2.5, 0.62, "tn-dot-spark-a"]],
  [[0, -2.6, 0.72, "tn-dot-spark-a"], [1, 2.6, 0.54, "tn-dot-spark-c"]],
  [[0, -3.0, 0.78, "tn-dot-spark-a"], [1, 2.8, 0.62, "tn-dot-spark-b"], [0.28, 0, -1, "tn-dot-spark-c"]],
  [[0, -3.2, 0.82, "tn-dot-spark-a"], [1, 3.0, 0.7, "tn-dot-spark-b"], [0.22, 0, -1, "tn-dot-spark-c"], [0.82, 0, -0.5, "tn-dot-spark-d"]],
]

function DotMatrixNumeral({ text, total, tier, ascent, sparkCount, sparkRadius, transition }: {
  text: string; total: number; tier: ActiveSessionsHeatTier; ascent: number; sparkCount: number; sparkRadius: number; transition: ActiveSessionsDigitTransition | null
}) {
  const gradId = useId()
  const isCap = text.length >= 3
  const pitch = isCap ? 2.25 : text.length === 2 ? 2.75 : 3.25
  const r = (isCap ? 0.86 : text.length === 2 ? 1.06 : 1.24) * (1 + ascent * 0.06)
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
  const sparks = SPARK_POSITIONS[sparkCount] ?? []

  return (
    <svg
      data-slot="active-sessions-dot-matrix"
      data-heat-tier={tier}
      data-energized={total >= 6 && total <= 9 ? "true" : undefined}
      data-ascent={useGrad ? ascent.toFixed(1) : undefined}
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
            <stop offset="0%" style={{ stopColor: "var(--dot-g0, currentColor)" }} />
            <stop offset="50%" style={{ stopColor: "var(--dot-g1, currentColor)" }} />
            <stop offset="100%" style={{ stopColor: "var(--dot-g2, currentColor)" }} />
          </linearGradient>
        </defs>
      )}
      <g key={activeTransition?.seq ?? 0}>
        {dots.map((d) =>
          d.phase === "lit" ? (
            <g key={d.key}>
              <circle data-dot-phase="halo" cx={d.cx} cy={d.cy} r={r * 1.48} fill={dotFill} />
              <circle data-dot-phase="lit" cx={d.cx} cy={d.cy} r={r} fill={dotFill} />
            </g>
          ) : (
            <circle key={d.key} data-dot-phase={d.phase} cx={d.cx} cy={d.cy} r={r} fill={dotFill} />
          ),
        )}
      </g>
      {sparks.map(([wf, dx, yf, cls], idx) => (
        <circle key={idx} data-dot-spark="" cx={width * wf + dx} cy={yf < 0 ? yf : height * yf} r={sparkRadius} fill={dotFill} className={cls} />
      ))}
    </svg>
  )
}

export function ActiveSessionsRailCounterView({ snapshot, initialOpen = false, live = false, onOpenBot, onOpenThread }: {
  snapshot: ActiveSessionsSnapshot; initialOpen?: boolean; live?: boolean; onOpenBot?: (botId: string) => void; onOpenThread?: (channelId: string) => void
}) {
  const isMobile = useIsMobile()
  const hoverCapable = useHoverCapable()
  const { open, pinned, transition, close, handlePointerEnter, handlePointerLeave, handleOpenChange } = useActiveSessionsMeterInteraction({
    total: snapshot.total, enableHover: hoverCapable && !isMobile, persistWhenPinned: !isMobile, initialOpen,
  })
  useInboxOutsideDismiss(open && isMobile && snapshot.total > 0, close, isActiveSessionsOutsideDismissExempt)

  if (snapshot.total <= 0) return null
  const displayCount = formatActiveSessionsCount(snapshot.total)
  const ascent = resolveActiveSessionsAscent(snapshot.total)
  const useGrad = snapshot.tier === "astral" || snapshot.tier === "liftoff"
  const spark = SPARK_SPECS.find(([min]) => snapshot.total >= min)
  const motionStyle: CSSProperties | undefined = spark || useGrad ? ({
    ...(useGrad ? { "--dot-ascent": String(ascent), "--dot-ascent-lo": `${Math.round(Math.min(1, ascent * 2) * 100)}%`, "--dot-ascent-hi": `${Math.round(Math.max(0, (ascent - 0.5) * 2) * 100)}%` } : {}),
    ...(spark ? { "--spark-dur": spark[2], "--spark-rise": spark[3], "--spark-alpha": spark[4] } : {}),
  } as CSSProperties) : undefined
  const preload = () => { void LazyPopoverBody.preload().catch(() => undefined) }

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={false}>
      <div className="relative flex w-full justify-center" onPointerEnter={(e) => { if (e.pointerType !== "touch") { preload(); handlePointerEnter(e) } }} onPointerLeave={handlePointerLeave}>
        <PopoverTrigger
          render={(
            <button
              type="button"
              data-testid={tid.serverRailActiveSessions}
              data-slot="community-server-rail-active-sessions"
              data-heat-tier={snapshot.tier}
              data-open={open ? "true" : undefined}
              data-pinned={pinned && !isMobile ? "true" : undefined}
              aria-label={`${displayCount} running`}
              onFocus={preload}
              className="relative grid size-11 shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0 transition-colors duration-150 hover:bg-sidebar-accent/70 data-[open=true]:bg-sidebar-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-10"
            >
              <span
                data-slot="community-server-rail-active-sessions-value"
                data-heat-tier={snapshot.tier}
                data-energized={snapshot.total >= 6 && snapshot.total <= 9 ? "true" : undefined}
                aria-hidden="true"
                style={motionStyle}
                className={cn("relative inline-flex items-center justify-center leading-none select-none", snapshot.tier === "warm" ? "text-foreground/75" : "text-primary")}
              >
                <DotMatrixNumeral text={displayCount} total={snapshot.total} tier={snapshot.tier} ascent={ascent} sparkCount={spark?.[1] ?? 0} sparkRadius={spark?.[5] ?? 0} transition={transition} />
              </span>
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
        data-pinned={pinned && !isMobile ? "true" : undefined}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        className={isMobile
          ? "flex max-h-[min(32rem,calc(100dvh-7.5rem))] w-[calc(100vw-1.5rem)] max-w-96 flex-col overflow-hidden p-0"
          : "flex max-h-[min(34rem,calc(100dvh-7.5rem))] w-80 flex-col overflow-hidden p-0"}
      >
        {open && (
          <Suspense fallback={null}>
            <LazyPopoverBody.Component snapshot={snapshot} live={live} showClose={pinned && !isMobile} closeOnNavigate={isMobile} onClose={close} onOpenBot={onOpenBot} onOpenThread={onOpenThread} />
          </Suspense>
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
  return enabled && snapshot.total > 0 ? <ActiveSessionsRailCounterView snapshot={snapshot} live /> : null
}
