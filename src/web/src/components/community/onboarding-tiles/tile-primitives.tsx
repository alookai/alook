"use client"

import type { ReactNode } from "react"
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
          className={cn(titleAlign === "end" ? styles.mono : undefined, titleAlign === "start" ? styles.ink : styles.mutedInk)}
        >
          {title}
        </text>
      ) : null}
    </>
  )
}
