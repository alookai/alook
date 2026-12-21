"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const AtSignIcon = createLayeredAnimatedIcon(["at-sign"], [
  {
    motion: { scale: [1, 0.8, 1], duration: 0.5, delay: 0.2 },
    origin: [12, 12],
    artwork: <circle cx="12" cy="12" r="4" />,
  },
  {
    motion: { rotate: [0, 24, -8, 0], duration: 0.8, times: [0, 0.4, 0.75, 1] },
    origin: [12, 12],
    artwork: <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />,
  },
])
