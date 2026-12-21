"use client"
import { createScaleAnimatedIcon } from "../animated-icon"

export const MailIcon = createScaleAnimatedIcon(["mail"], {
  scaleY: [1, -0.8, -0.8, 1],
  duration: 0.8,
  times: [0, 0.4, 0.65, 1],
  origin: [12, 7],
  paths: ["m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7"],
  staticAfter: <rect x="2" y="4" width="20" height="16" rx="2" />,
})
