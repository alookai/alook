"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const DicesIcon = createLayeredAnimatedIcon(["dices"], [
  {
    motion: { rotate: [0, -10, 6, 0], duration: 0.45 },
    origin: [8, 16],
    artwork: <><rect width="12" height="12" x="2" y="10" rx="2" ry="2" /><path d="M6 18h.01" /><path d="M10 14h.01" /></>,
  },
  {
    motion: { rotate: [0, 8, -4, 0], translateY: [0, -1, 0], duration: 0.45 },
    origin: [15, 8],
    artwork: <><path d="m17.92 14 3.5-3.5a2.24 2.24 0 0 0 0-3l-5-4.92a2.24 2.24 0 0 0-3 0L10 6" /><path d="M15 6h.01" /><path d="M18 9h.01" /></>,
  },
])
