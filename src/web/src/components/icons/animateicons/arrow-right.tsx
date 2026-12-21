"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ArrowRightIcon = createNudgeAnimatedIcon(["arrow-right"], {
  x: [0, -2, 4, 0],
  times: [0, 0.2, 0.6, 1],
  paths: ["M5 12h14", "m12 5 7 7-7 7"],
})
