"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ReplyIcon = createNudgeAnimatedIcon(["reply"], {
  x: [0, -2, 0.6, 0],
  times: [0, 0.35, 0.7, 1],
  paths: ["M20 18v-2a4 4 0 0 0-4-4H4", "m9 17-5-5 5-5"],
})
