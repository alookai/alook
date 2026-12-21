"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const ListChevronsUpDownIcon = createLayeredAnimatedIcon(["list-chevrons-up-down"], [
  ...[5, 12, 19].map((y, index) => ({
    motion: { scaleX: [1, 0.6, 1], duration: 0.5, delay: index * 0.1 },
    origin: [3, y] as const,
    artwork: <path d={`M3 ${y}h8`} />,
  })),
  { motion: { y: [0, -2, 0.5, 0], times: [0, 0.35, 0.7, 1] }, artwork: <path d="m15 8 3-3 3 3" /> },
  { motion: { y: [0, 2, -0.5, 0], times: [0, 0.35, 0.7, 1] }, artwork: <path d="m15 16 3 3 3-3" /> },
])
