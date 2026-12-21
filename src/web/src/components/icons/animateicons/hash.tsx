"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const LINES: readonly [number, number, number, number, number, number, number][] = [
  [4, 20, 9, 9, 1.5, 0, 0],
  [4, 20, 15, 15, -1.5, 0, 0.07],
  [10, 8, 3, 21, 0, -1.5, 0.14],
  [16, 14, 3, 21, 0, 1.5, 0.21],
]

export const HashIcon = createLayeredAnimatedIcon(
  ["hash"],
  LINES.map(([x1, x2, y1, y2, dx, dy, delay]) => ({
    motion: { x: [0, dx, dx * -0.27, 0], y: [0, dy, dy * -0.27, 0], duration: 0.5, times: [0, 0.35, 0.7, 1], delay },
    artwork: <line x1={x1} x2={x2} y1={y1} y2={y2} />,
  })),
)
