"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const RotateCcwIcon = createRotateAnimatedIcon(["rotate-ccw"], {
  rotate: [0, -360],
  scale: [1, 0.9, 1],
  duration: 0.8,
  instantReset: true,
  paths: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"],
})
