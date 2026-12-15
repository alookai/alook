"use client"

import { Suspense } from "react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  useActiveSessions,
  useActiveSessionsMeterInteraction,
} from "@/hooks/community/use-active-sessions"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  formatActiveSessionsCount,
  type ActiveSessionsHeatTier,
  type ActiveSessionsSnapshot,
} from "@/lib/community/rail/active-sessions-model"
import { tid } from "@/lib/community/testids"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"

const LazyPopoverBody = createPreloadableLazy(() =>
  import("./active-sessions-popover-content").then((m) => m.ActiveSessionsPopoverBody),
)

const DOT_MATRIX_GLYPHS: Readonly<Record<string, readonly string[]>> = {
  "0": [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  "1": [".#.", "##.", ".#.", ".#.", ".#.", ".#.", "###"],
  "2": [".###.", "#...#", "....#", "..##.", ".#...", "#....", "#####"],
  "3": [".###.", "#...#", "....#", "..##.", "....#", "#...#", ".###."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": [".###.", "#....", "####.", "#...#", "#...#", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  "9": [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
  "+": ["...", "...", ".#.", "###", ".#.", "...", "..."],
}

function DotMatrixNumeral({
  text,
  tier,
}: {
  text: string
  tier: ActiveSessionsHeatTier
}) {
  const isCap = text.length >= 3
  const isTwoDigit = text.length === 2
  const pitch = isCap ? 2.25 : isTwoDigit ? 2.75 : 3.25
  const baseRadius = isCap ? 0.86 : isTwoDigit ? 1.06 : 1.24
  const radius = tier === "overdrive" ? baseRadius * 1.08 : baseRadius
  const gapCols = isCap ? 1 : 1.25

  const dots: Array<{ key: string; cx: number; cy: number }> = []
  let colOffset = 0
  const chars = [...text]
  for (let i = 0; i < chars.length; i++) {
    const rows = DOT_MATRIX_GLYPHS[chars[i]!]
    if (!rows) continue
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!
      for (let c = 0; c < row.length; c++) {
        if (row[c] === "#") {
          dots.push({
            key: `${i}-${r}-${c}`,
            cx: (colOffset + c) * pitch + radius,
            cy: r * pitch + radius,
          })
        }
      }
    }
    colOffset += (rows[0]?.length ?? 0) + (i < chars.length - 1 ? gapCols : 0)
  }

  const width = (Math.max(1, colOffset) - 1) * pitch + radius * 2
  const height = 6 * pitch + radius * 2

  return (
    <svg
      data-slot="active-sessions-dot-matrix"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      className="block overflow-visible"
    >
      {dots.map((dot) => (
        <circle key={dot.key} cx={dot.cx} cy={dot.cy} r={radius} fill="currentColor" />
      ))}
    </svg>
  )
}

export function ActiveSessionsRailCounterView({
  snapshot,
  initialOpen = false,
}: {
  snapshot: ActiveSessionsSnapshot
  initialOpen?: boolean
}) {
  const isMobile = useIsMobile()
  const hoverCapable = useHoverCapable()
  const {
    open,
    popping,
    handlePointerEnter,
    handlePointerLeave,
    handleOpenChange,
  } = useActiveSessionsMeterInteraction({
    total: snapshot.total,
    enableHover: hoverCapable && !isMobile,
    initialOpen,
  })

  if (snapshot.total <= 0) return null

  const displayCount = formatActiveSessionsCount(snapshot.total)
  const ariaLabel = `${displayCount} running`

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <div
        className="relative flex w-full justify-center"
        onPointerEnter={() => {
          void LazyPopoverBody.preload().catch(() => undefined)
          handlePointerEnter()
        }}
        onPointerLeave={handlePointerLeave}
      >
        <PopoverTrigger
          render={(
            <button
              type="button"
              data-testid={tid.serverRailActiveSessions}
              data-slot="community-server-rail-active-sessions"
              data-heat-tier={snapshot.tier}
              data-pop={popping ? "true" : undefined}
              data-open={open ? "true" : undefined}
              aria-label={ariaLabel}
              onFocus={() => { void LazyPopoverBody.preload().catch(() => undefined) }}
              className="relative grid size-11 shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0 transition-colors duration-150 hover:bg-sidebar-accent/70 data-[open=true]:bg-sidebar-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-10"
            >
              <span
                data-slot="community-server-rail-active-sessions-value"
                data-heat-tier={snapshot.tier}
                data-pop={popping ? "true" : undefined}
                aria-hidden="true"
                className="relative inline-flex items-center justify-center leading-none select-none"
              >
                <DotMatrixNumeral text={displayCount} tier={snapshot.tier} />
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
        data-testid={tid.serverRailActiveSessionsPopover}
        data-slot="community-server-rail-active-sessions-popover"
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        className={
          isMobile
            ? "flex max-h-[min(32rem,calc(100dvh-7.5rem))] w-[calc(100vw-1.5rem)] max-w-96 flex-col overflow-hidden p-0"
            : "flex max-h-[min(34rem,calc(100dvh-7.5rem))] w-80 flex-col overflow-hidden p-0"
        }
      >
        {open && (
          <Suspense fallback={null}>
            <LazyPopoverBody.Component snapshot={snapshot} />
          </Suspense>
        )}
      </PopoverContent>
    </Popover>
  )
}

export function ActiveSessionsRailCounter({
  isWorkThreadsRoute = false,
  eagerWorkThreads = false,
}: {
  isWorkThreadsRoute?: boolean
  eagerWorkThreads?: boolean
}) {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const registry = useOptionalCommunityDbRegistry()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const snapshot = useActiveSessions({ enabled, isWorkThreadsRoute, eagerWorkThreads })

  if (!enabled || snapshot.total <= 0) return null
  return <ActiveSessionsRailCounterView snapshot={snapshot} />
}
