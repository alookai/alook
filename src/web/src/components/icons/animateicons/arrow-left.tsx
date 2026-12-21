"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ArrowLeftIcon = createNudgeAnimatedIcon(["arrow-left"], {
  x: [0, 2, -4, 0],
  times: [0, 0.2, 0.6, 1],
  paths: ["m12 19-7-7 7-7", "M19 12H5"],
})
