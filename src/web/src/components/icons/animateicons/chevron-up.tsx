"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ChevronUpIcon = createNudgeAnimatedIcon(["chevron-up"], {
  y: [0, -2.5, 0.625, 0],
  times: [0, 0.4, 0.75, 1],
  paths: ["m18 15-6-6-6 6"],
  animateOnPath: true,
})
