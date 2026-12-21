"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const MonitorDotIcon = createLayeredAnimatedIcon(["monitor-dot"], [
  {
    motion: { rotate: [0, -5, 4, -2, 0], duration: 0.7 },
    origin: [12, 17],
    children: [
      { static: <path d="M22 12.307V15a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8.693" /> },
      { motion: { scale: [1, 1.25, 1], duration: 0.5, delay: 0.1 }, origin: [19, 6], artwork: <circle cx="19" cy="6" r="3" /> },
    ],
  },
  { static: <><path d="M12 17v4" /><path d="M8 21h8" /></> },
])
