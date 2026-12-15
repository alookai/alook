"use client"

import { Suspense } from "react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useActiveSessions, useActiveSessionsMeterInteraction } from "@/hooks/community/use-active-sessions"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { formatActiveSessionsCount, type ActiveSessionsHeatTier, type ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { tid } from "@/lib/community/testids"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"

const LazyPopoverBody = createPreloadableLazy(() =>
  import("./active-sessions-popover-content").then((m) => m.ActiveSessionsPopoverBody),
)

const TIER_TEXT_CLASS: Record<ActiveSessionsHeatTier, string> = { warm: "text-foreground/75", charged: "text-warning", overdrive: "text-destructive" }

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

function DotMatrixNumeral({ text, tier }: { text: string; tier: ActiveSessionsHeatTier }) {
  const isCap = text.length >= 3
  const pitch = isCap ? 2.25 : text.length === 2 ? 2.75 : 3.25
  const r = (isCap ? 0.86 : text.length === 2 ? 1.06 : 1.24) * (tier === "overdrive" ? 1.08 : 1)
  const gap = isCap ? 1 : 1.25
  const dots: Array<{ key: string; cx: number; cy: number }> = []
  let colOffset = 0

  for (const [i, ch] of [...text].entries()) {
    const rows = DOT_GLYPHS[ch]?.split("/")
    if (!rows) continue
    rows.forEach((row, ry) => {
      for (let cx = 0; cx < row.length; cx++) {
        if (row[cx] === "1") dots.push({ key: `${i}-${ry}-${cx}`, cx: (colOffset + cx) * pitch + r, cy: ry * pitch + r })
      }
    })
    colOffset += (rows[0]?.length ?? 0) + (i < text.length - 1 ? gap : 0)
  }

  const width = (Math.max(1, colOffset) - 1) * pitch + r * 2
  const height = 6 * pitch + r * 2
  return (
    <svg data-slot="active-sessions-dot-matrix" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" className="block overflow-visible">
      {dots.map((d) => <circle key={d.key} cx={d.cx} cy={d.cy} r={r} fill="currentColor" />)}
    </svg>
  )
}

export function ActiveSessionsRailCounterView({ snapshot, initialOpen = false }: { snapshot: ActiveSessionsSnapshot; initialOpen?: boolean }) {
  const isMobile = useIsMobile()
  const hoverCapable = useHoverCapable()
  const { open, popping, handlePointerEnter, handlePointerLeave, handleOpenChange } = useActiveSessionsMeterInteraction({
    total: snapshot.total,
    enableHover: hoverCapable && !isMobile,
    initialOpen,
  })

  if (snapshot.total <= 0) return null
  const displayCount = formatActiveSessionsCount(snapshot.total)
  const preload = () => { void LazyPopoverBody.preload().catch(() => undefined) }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <div
        className="relative flex w-full justify-center"
        onPointerEnter={(e) => { if (e.pointerType !== "touch") { preload(); handlePointerEnter(e) } }}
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
              aria-label={`${displayCount} running`}
              onFocus={preload}
              className="relative grid size-11 shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0 transition-colors duration-150 hover:bg-sidebar-accent/70 data-[open=true]:bg-sidebar-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-10"
            >
              <span
                data-slot="community-server-rail-active-sessions-value"
                data-heat-tier={snapshot.tier}
                data-pop={popping ? "true" : undefined}
                aria-hidden="true"
                className={cn("relative inline-flex items-center justify-center leading-none select-none", TIER_TEXT_CLASS[snapshot.tier])}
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
        className={isMobile
          ? "flex max-h-[min(32rem,calc(100dvh-7.5rem))] w-[calc(100vw-1.5rem)] max-w-96 flex-col overflow-hidden p-0"
          : "flex max-h-[min(34rem,calc(100dvh-7.5rem))] w-80 flex-col overflow-hidden p-0"}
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

export function ActiveSessionsRailCounter({ isWorkThreadsRoute = false }: { isWorkThreadsRoute?: boolean }) {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const registry = useOptionalCommunityDbRegistry()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const snapshot = useActiveSessions({ enabled, isWorkThreadsRoute })
  return enabled && snapshot.total > 0 ? <ActiveSessionsRailCounterView snapshot={snapshot} /> : null
}
