"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const GaugeIcon = createRotateAnimatedIcon(["gauge"], {
  rotate: [0, -95, 25, -5, 0],
  duration: 0.9,
  times: [0, 0.3, 0.65, 0.85, 1],
  origin: [12, 14],
  paths: ["m12 14 4-4"],
  staticAfter: <path d="M3.34 19a10 10 0 1 1 17.32 0" />,
})
