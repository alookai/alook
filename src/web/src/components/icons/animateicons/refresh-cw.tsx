"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const RefreshCwIcon = createRotateAnimatedIcon(["refresh-cw"], {
  rotate: [0, 180],
  scale: [1, 0.92, 1],
  duration: 0.9,
  instantReset: true,
  paths: ["M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5"],
})
