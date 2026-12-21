"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ArrowUpRightIcon = createNudgeAnimatedIcon(["arrow-up-right"], {
  x: [0, -1.5, 3, 0],
  y: [0, 1.5, -3, 0],
  times: [0, 0.2, 0.6, 1],
  paths: ["M7 7h10v10", "M7 17 17 7"],
})
