"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ArrowDownIcon = createNudgeAnimatedIcon(["arrow-down"], {
  y: [0, -2, 4, 0],
  times: [0, 0.2, 0.6, 1],
  paths: ["M12 5v14", "m19 12-7 7-7-7"],
})
