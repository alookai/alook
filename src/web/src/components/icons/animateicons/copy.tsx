"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const CopyIcon = createLayeredAnimatedIcon(["copy"], [
  {
    motion: { x: [0, -3, 0], y: [0, -3, 0], rotate: [0, 360], duration: 0.9, instantReset: true },
    origin: [15, 15],
    artwork: <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />,
  },
  {
    motion: { x: [0, 3, 0], y: [0, 3, 0], duration: 0.9 },
    artwork: <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />,
  },
])
