"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const InfoIcon = createLayeredAnimatedIcon(["info"], [
  {
    motion: { scale: [1, 1.08, 0.97, 1], times: [0, 0.35, 0.7, 1] },
    origin: [12, 12],
    artwork: <circle cx="12" cy="12" r="10" />,
  },
  { static: <path d="M12 16v-4" /> },
  {
    motion: { y: [0, -2, 0.6, 0], times: [0, 0.35, 0.7, 1], delay: 0.08 },
    artwork: <path d="M12 8h.01" />,
  },
])
