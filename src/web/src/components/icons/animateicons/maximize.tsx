"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const CORNERS: readonly [string, number, number][] = [
  ["M8 3H5a2 2 0 0 0-2 2v3", -1.5, -1.5],
  ["M21 8V5a2 2 0 0 0-2-2h-3", 1.5, -1.5],
  ["M3 16v3a2 2 0 0 0 2 2h3", -1.5, 1.5],
  ["M16 21h3a2 2 0 0 0 2-2v-3", 1.5, 1.5],
]

export const MaximizeIcon = createLayeredAnimatedIcon(
  ["maximize"],
  CORNERS.map(([d, dx, dy]) => ({
    motion: { x: [0, dx, -dx * 0.2, 0], y: [0, dy, -dy * 0.2, 0], times: [0, 0.35, 0.7, 1] },
    artwork: <path d={d} />,
  })),
)
