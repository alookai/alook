"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ChevronRightIcon = createNudgeAnimatedIcon(["chevron-right"], {
  x: [0, 2.5, -0.625, 0],
  times: [0, 0.4, 0.75, 1],
  paths: ["m9 18 6-6-6-6"],
  animateOnPath: true,
})
