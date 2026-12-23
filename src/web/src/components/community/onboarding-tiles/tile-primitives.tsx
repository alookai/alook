"use client"

import type { CSSProperties, ReactNode } from "react"
import { cn } from "@/lib/utils"
import { TileDefs, tileIds } from "./tile-defs"
import styles from "./onboarding-tiles.module.css"

export type TileIds = ReturnType<typeof tileIds>

export function TileSvg({
  idPrefix,
  label,
  children,
}: {
  idPrefix: string
  label: string
  children: (id: TileIds) => ReactNode
}) {
  const id = tileIds(idPrefix)
  return (
    <svg
      viewBox="0 0 200 130"
      role="img"
      aria-label={label}
      data-ot-svg=""
      className={cn("ot-svg", styles.svg)}
    >
      <TileDefs idPrefix={idPrefix} />
      {children(id)}
    </svg>
  )
}

export function TileIcon({
  id,
  size,
  x = -size / 2,
  y = -size / 2,
  className,
  style,
}: {
  id: string
  size: number
  x?: number
  y?: number
  className?: string
  style?: CSSProperties
}) {
  return (
    <svg x={x} y={y} width={size} height={size} viewBox="0 0 24 24" className={className} style={style}>
      <use href={`#${id}`} />
    </svg>
  )
}

export function TilePulseDot({
  haloR,
  coreR,
  fillClassName,
  className,
  rmHide,
}: {
  haloR: number
  coreR: number
  fillClassName: string
  className: string
  rmHide?: boolean
}) {
  return (
    <g
      data-ot-anim=""
      data-ot-rm={rmHide ? "hide" : undefined}
      className={cn(styles.originCenter, className)}
    >
      <circle cx="0" cy="0" r={haloR} className={fillClassName} opacity="0.22" />
      <circle cx="0" cy="0" r={coreR} className={fillClassName} />
    </g>
  )
}

export function TileAvatar({
  discId,
  faceId,
  size = 32,
  ringFill = "var(--tn-surface-2, var(--muted))",
  showStatus = true,
  onlineClassName,
}: {
  discId: string
  faceId: string
  size?: number
  ringFill?: string
  showStatus?: boolean
  onlineClassName?: string
}) {
  const half = size / 2
  const dotPos = half * 0.75
  const outerR = Math.max(3.6, size * 0.155)
  const innerR = outerR * 0.65

  return (
    <>
      <svg x={-half} y={-half} width={size} height={size} viewBox="0 0 36 36">
        <g clipPath={`url(#${discId})`}>
          <use href={`#${faceId}`} />
        </g>
      </svg>
      {showStatus ? (
        <>
          <circle cx={dotPos} cy={dotPos} r={outerR} fill={ringFill} />
          {onlineClassName ? (
            <circle cx={dotPos} cy={dotPos} r={innerR} className={styles.offlineFill} />
          ) : null}
          <circle
            cx={dotPos}
            cy={dotPos}
            r={innerR}
            data-ot-anim={onlineClassName ? "" : undefined}
            className={cn(styles.onlineFill, onlineClassName)}
          />
        </>
      ) : null}
    </>
  )
}

export function TileWindow({
  x,
  y,
  width,
  height,
  title,
  titleAlign = "end",
  headerHeight = 18,
}: {
  x: number
  y: number
  width: number
  height: number
  title?: string
  titleAlign?: "start" | "end"
  headerHeight?: number
}) {
  const dotY = y + headerHeight / 2
  return (
    <>
      <rect x={x} y={y} width={width} height={height} rx="11" className={styles.surface} />
      <line
        x1={x}
        y1={y + headerHeight}
        x2={x + width}
        y2={y + headerHeight}
        stroke="var(--tn-line, var(--border))"
        strokeWidth="1"
      />
      <circle cx={x + 10} cy={dotY} r="2.1" className={styles.mutedInk} opacity="0.45" />
      <circle cx={x + 17.5} cy={dotY} r="2.1" className={styles.mutedInk} opacity="0.45" />
      {title ? (
        <text
          x={titleAlign === "end" ? x + width - 8 : x + 26}
          y={dotY + 2.5}
          textAnchor={titleAlign}
          fontSize="7.5"
          fontWeight={titleAlign === "start" ? "600" : "500"}
          className={cn(
            titleAlign === "end" ? styles.mono : undefined,
            titleAlign === "start" ? styles.ink : styles.mutedInk,
          )}
        >
          {title}
        </text>
      ) : null}
    </>
  )
}

const STEP_ROW_LAYOUTS = {
  compact: {
    x: 103, width: 74, height: 26, rx: 7, ys: [45, 77] as const,
    surface: styles.surface, leadingDot: false,
    labelX: 110, labelY: 8, barY: 16, barW: 44, barH: 4, checkX: 166, checkR: 6.5,
  },
  wide: {
    x: 36, width: 128, height: 22, rx: 6, ys: [55, 83] as const,
    surface: styles.recessed, leadingDot: true,
    labelX: 55, labelY: 6, barY: 13, barW: 84, barH: 3.5, checkX: 152, checkR: 6,
  },
} as const

export function TileStepRows({
  variant,
  labelWidths,
  checkId,
}: {
  variant: keyof typeof STEP_ROW_LAYOUTS
  labelWidths: readonly [number, number]
  checkId: string
}) {
  const cfg = STEP_ROW_LAYOUTS[variant]
  const stepClasses = [
    [styles.stepBar1, styles.stepCheck1, false],
    [styles.stepBar2, styles.stepCheck2, true],
  ] as const

  return (
    <>
      {cfg.ys.map((y, idx) => {
        const [barCls, checkCls, rmHide] = stepClasses[idx]!
        return (
          <g key={y}>
            <rect x={cfg.x} y={y} width={cfg.width} height={cfg.height} rx={cfg.rx} className={cfg.surface} />
            {cfg.leadingDot ? <circle cx={cfg.x + 10} cy={y + cfg.height / 2} r="2.8" className={styles.blueFill} /> : null}
            <rect x={cfg.labelX} y={y + cfg.labelY} width={labelWidths[idx]} height="3" rx="1.5" className={styles.mutedInk} opacity="0.55" />
            <rect x={cfg.labelX} y={y + cfg.barY} width={cfg.barW} height={cfg.barH} rx={cfg.barH / 2} fill="var(--tn-line, var(--border))" opacity="0.55" />
            <rect x={cfg.labelX} y={y + cfg.barY} width={cfg.barW} height={cfg.barH} rx={cfg.barH / 2} data-ot-anim="" className={cn(styles.blueFill, styles.originLeft, barCls)} />
            <g transform={`translate(${cfg.checkX} ${y + cfg.height / 2})`}>
              <g data-ot-anim="" data-ot-rm={rmHide ? "hide" : undefined} className={cn(styles.originCenter, checkCls)}>
                <circle cx="0" cy="0" r={cfg.checkR} className={styles.onlineFill} opacity="0.16" />
                <TileIcon id={checkId} size={9} className="ot-accent" />
              </g>
            </g>
          </g>
        )
      })}
    </>
  )
}
