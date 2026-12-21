"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const ExternalLinkIcon = createNudgeAnimatedIcon(["external-link"], {
  x: [0, 1.5, -0.4, 0],
  y: [0, -1.5, 0.4, 0],
  times: [0, 0.4, 0.75, 1],
  paths: ["M15 3h6v6", "M10 14 21 3"],
  staticAfter: <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />,
})
