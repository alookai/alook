"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ChevronDownIcon = createNudgeAnimatedIcon(["chevron-down"], {
  y: [0, 2.5, -0.625, 0],
  times: [0, 0.4, 0.75, 1],
  paths: ["m6 9 6 6 6-6"],
  animateOnPath: true,
})
