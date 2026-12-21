"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const LogOutIcon = createNudgeAnimatedIcon(["log-out"], {
  x: [0, -1, 1.6, 0],
  times: [0, 0.25, 0.65, 1],
  paths: ["m16 17 5-5-5-5", "M21 12H9"],
  staticAfter: <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />,
})
