"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const CircleAlertIcon = createLayeredAnimatedIcon(["circle-exclamation-point", "alert-circle", "circle-alert"], [
  {
    motion: { scale: [1, 1.08, 0.96, 1], times: [0, 0.35, 0.7, 1] },
    origin: [12, 12],
    artwork: <circle cx="12" cy="12" r="10" />,
  },
  {
    motion: { rotate: [0, -14, 10, -5, 0] },
    origin: [12, 12],
    artwork: <><line x1="12" x2="12" y1="8" y2="12" /><line x1="12" x2="12.01" y1="16" y2="16" /></>,
  },
])
