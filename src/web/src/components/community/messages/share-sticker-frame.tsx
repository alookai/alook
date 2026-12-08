"use client"

import type { RefObject } from "react"
import { useShareStickerFrameSize } from "@/hooks/community/use-share-sticker-frame-size"
import { computeStickerFrameGeometry } from "@/lib/community/media/share-sticker-frame"

export function ShareStickerFrame({ targetRef }: { targetRef: RefObject<HTMLDivElement | null> }) {
  const size = useShareStickerFrameSize(targetRef)

  const geometry = computeStickerFrameGeometry(size.width, size.height, size.dark)
  return (
    <svg
      data-share-sticker-frame=""
      aria-hidden="true"
      width={geometry.width}
      height={geometry.height}
      viewBox={`0 0 ${geometry.width} ${geometry.height}`}
      preserveAspectRatio="none"
      className="pointer-events-none absolute inset-0 z-0 size-full overflow-visible"
    >
      <defs>
        <linearGradient id={geometry.gradId} x1="0%" y1="0%" x2="100%" y2="62%">
          <stop offset="26%" stopColor={geometry.sheenEdge} />
          <stop offset="39%" stopColor={geometry.sheenPeak} />
          <stop offset="50%" stopColor={geometry.sheenMid} />
          <stop offset="60%" stopColor={geometry.sheenEdge} />
        </linearGradient>
      </defs>
      <path
        d={geometry.outerPath}
        transform="translate(0 1.75)"
        fill={geometry.shadowFill}
        stroke={geometry.shadowHalo}
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      <path
        d={geometry.outerPath}
        fill={geometry.rimFill}
        stroke={geometry.rimStroke}
        strokeWidth="0.8"
        strokeLinejoin="round"
      />
      <path d={geometry.innerPath} fill={geometry.faceFill} />
      <path d={geometry.innerPath} fill={`url(#${geometry.gradId})`} />
    </svg>
  )
}
