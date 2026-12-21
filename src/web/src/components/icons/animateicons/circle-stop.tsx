"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const CircleStopIcon = createLayeredAnimatedIcon(["circle-stop", "stop-circle"], [
  {
    motion: { scale: [1, 1.1, 0.96, 1], times: [0, 0.35, 0.7, 1] },
    origin: [12, 12],
    artwork: <circle cx="12" cy="12" r="10" />,
  },
  {
    motion: { scale: [1, 1.3, 0.9, 1], duration: 0.5, times: [0, 0.35, 0.7, 1] },
    origin: [12, 12],
    artwork: <rect x="9" y="9" width="6" height="6" rx="1" />,
  },
])
