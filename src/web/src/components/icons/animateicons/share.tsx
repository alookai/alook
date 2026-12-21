"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const ShareIcon = createLayeredAnimatedIcon(["share"], [
  {
    motion: { y: [0, 1.5, -1, 0], times: [0, 0.3, 0.7, 1] },
    artwork: <><path d="M12 2v13" /><path d="m16 6-4-4-4 4" /></>,
  },
  {
    motion: { scaleY: [1, 0.94, 1.02, 1], times: [0, 0.3, 0.7, 1] },
    origin: [12, 22],
    artwork: <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />,
  },
])
