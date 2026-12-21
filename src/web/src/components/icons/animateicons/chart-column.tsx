"use client"
import { createScaleAnimatedIcon } from "../animated-icon"

export const ChartColumnIcon = createScaleAnimatedIcon(["chart-column", "bar-chart-3"], {
  scaleY: [1, 0.4, 1.05, 1],
  times: [0, 0.35, 0.75, 1],
  origin: [12, 17],
  staticBefore: <path d="M3 3v16a2 2 0 0 0 2 2h16" />,
  items: [
    { artwork: <path d="M8 17v-3" />, delay: 0 },
    { artwork: <path d="M13 17V5" />, delay: 0.1 },
    { artwork: <path d="M18 17V9" />, delay: 0.2 },
  ],
})
