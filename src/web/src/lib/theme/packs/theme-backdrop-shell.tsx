"use client"

import { useId, type ReactNode } from "react"
import safeZone from "./theme-safe-zone.module.css"

export type ThemeBackdropSurface = "sidebar" | "conversation" | "invite"

const SURFACE_CLASSES: Record<
  ThemeBackdropSurface,
  { host: string; safeBox: string; motif: string }
> = {
  sidebar: {
    host: safeZone.sidebarHost,
    safeBox: safeZone.sidebarSafeBox,
    motif: safeZone.sidebarMotif,
  },
  conversation: {
    host: safeZone.conversationHost,
    safeBox: safeZone.convSafeBox,
    motif: safeZone.convMotif,
  },
  invite: {
    host: safeZone.inviteHost,
    safeBox: safeZone.inviteSafeBox,
    motif: safeZone.inviteMotif,
  },
}

function useSvgId(prefix: string) {
  const raw = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  return (name: string) => `${prefix}-${raw}-${name}`
}

type BackdropMaskSpec =
  | {
      kind: "linear"
      colorVar: string
      stops: ReadonlyArray<{ offset: string; opacity: number }>
      x1?: string
      y1?: string
      x2?: string
      y2?: string
      gradientUnits?: "userSpaceOnUse" | "objectBoundingBox"
    }
  | {
      kind: "radial"
      colorVar: string
      stops: ReadonlyArray<{ offset: string; opacity: number }>
      cx: string
      cy: string
      r: string
    }

export type BackdropGridSpec = {
  size: number
  stroke: string
  strokeWidth: string
  rect?: { x?: number; y?: number; width: number; height: number }
  mask: BackdropMaskSpec
}

export function ThemeSafeZoneBackdrop({
  surface,
  decoration,
  idPrefix,
  backgroundViewBox,
  backgroundPreserveAspectRatio,
  grid,
  extraBackgroundDefs,
  beforeGridRects,
  afterGridRects,
  motifViewBox,
  motifPreserveAspectRatio,
  motifSvgClassName = "absolute inset-0 h-full w-full",
  children,
}: {
  surface: ThemeBackdropSurface
  decoration: string
  idPrefix: string
  backgroundViewBox: string
  backgroundPreserveAspectRatio: string
  grid: BackdropGridSpec
  extraBackgroundDefs?: (id: (name: string) => string) => ReactNode
  beforeGridRects?: (id: (name: string) => string) => ReactNode
  afterGridRects?: (id: (name: string) => string) => ReactNode
  motifViewBox: string
  motifPreserveAspectRatio: string
  motifSvgClassName?: string
  children: ReactNode | ((id: (name: string) => string) => ReactNode)
}) {
  const id = useSvgId(idPrefix)
  const gridId = id("grid")
  const maskGradId = id("mask-grad")
  const maskId = id("mask")
  const classes = SURFACE_CLASSES[surface]
  const [, , vbW, vbH] = backgroundViewBox.split(" ").map(Number)
  const gridRect = grid.rect ?? { x: 0, y: 0, width: vbW!, height: vbH! }

  return (
    <div aria-hidden="true" data-theme-decoration={decoration} className={classes.host}>
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox={backgroundViewBox}
        preserveAspectRatio={backgroundPreserveAspectRatio}
        fill="none"
      >
        <defs>
          {extraBackgroundDefs?.(id)}
          <pattern id={gridId} width={grid.size} height={grid.size} patternUnits="userSpaceOnUse">
            <path
              d={`M${grid.size} 0H0V${grid.size}`}
              stroke={grid.stroke}
              strokeWidth={grid.strokeWidth}
            />
          </pattern>
          {grid.mask.kind === "linear" ? (
            <linearGradient
              id={maskGradId}
              x1={grid.mask.x1 ?? "0"}
              y1={grid.mask.y1 ?? "0"}
              x2={grid.mask.x2 ?? "0"}
              y2={grid.mask.y2 ?? "1"}
              gradientUnits={grid.mask.gradientUnits}
            >
              {grid.mask.stops.map((s) => (
                <stop key={s.offset} offset={s.offset} stopColor={grid.mask.colorVar} stopOpacity={s.opacity} />
              ))}
            </linearGradient>
          ) : (
            <radialGradient id={maskGradId} cx={grid.mask.cx} cy={grid.mask.cy} r={grid.mask.r}>
              {grid.mask.stops.map((s) => (
                <stop key={s.offset} offset={s.offset} stopColor={grid.mask.colorVar} stopOpacity={s.opacity} />
              ))}
            </radialGradient>
          )}
          <mask id={maskId}>
            <rect
              x={gridRect.x ?? 0}
              y={gridRect.y ?? 0}
              width={gridRect.width}
              height={gridRect.height}
              fill={`url(#${maskGradId})`}
            />
          </mask>
        </defs>

        {beforeGridRects?.(id)}
        <rect
          x={gridRect.x ?? 0}
          y={gridRect.y ?? 0}
          width={gridRect.width}
          height={gridRect.height}
          fill={`url(#${gridId})`}
          mask={`url(#${maskId})`}
        />
        {afterGridRects?.(id)}
      </svg>

      <div className={classes.safeBox}>
        <div data-safe-zone-motif="" className={classes.motif}>
          <svg
            className={motifSvgClassName}
            viewBox={motifViewBox}
            preserveAspectRatio={motifPreserveAspectRatio}
            fill="none"
          >
            {typeof children === "function" ? children(id) : children}
          </svg>
        </div>
      </div>
    </div>
  )
}
