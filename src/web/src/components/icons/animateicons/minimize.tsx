"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const CORNERS: readonly [string, number, number][] = [
  ["M8 3v3a2 2 0 0 1-2 2H3", 1.5, 1.5],
  ["M21 8h-3a2 2 0 0 1-2-2V3", -1.5, 1.5],
  ["M3 16h3a2 2 0 0 1 2 2v3", 1.5, -1.5],
  ["M16 21v-3a2 2 0 0 1 2-2h3", -1.5, -1.5],
]

export const MinimizeIcon = createLayeredAnimatedIcon(
  ["minimize"],
  CORNERS.map(([d, dx, dy]) => ({
    motion: { x: [0, dx, -dx * 0.2, 0], y: [0, dy, -dy * 0.2, 0], times: [0, 0.35, 0.7, 1] },
    artwork: <path d={d} />,
  })),
)
