"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ArrowUpIcon = createNudgeAnimatedIcon(["arrow-up"], {
  y: [0, 2, -4, 0],
  times: [0, 0.2, 0.6, 1],
  paths: ["m5 12 7-7 7 7", "M12 19V5"],
})
