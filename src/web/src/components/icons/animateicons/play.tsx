"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const PlayIcon = createLayeredAnimatedIcon(["play"], [
  {
    motion: { x: [0.5, 3.5, -0.1, 0.5], normalX: 0.5, scale: [1, 1.1, 1, 1], times: [0, 0.4, 0.75, 1] },
    origin: [12, 12],
    artwork: <path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />,
  },
])
