"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const TriangleAlertIcon = createLayeredAnimatedIcon(["triangle-exclamation-point", "alert-triangle", "triangle-alert"], [
  {
    motion: { scale: [1, 1.07, 0.97, 1], times: [0, 0.35, 0.7, 1] },
    origin: [12, 13],
    artwork: <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />,
  },
  {
    motion: { rotate: [0, -14, 12, -6, 0] },
    origin: [12, 13],
    artwork: <><path d="M12 9v4" /><path d="M12 17h.01" /></>,
  },
])
