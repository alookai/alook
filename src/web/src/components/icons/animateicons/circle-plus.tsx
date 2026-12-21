"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const CirclePlusIcon = createLayeredAnimatedIcon(["circle-plus", "plus-circle"], [
  {
    motion: { scale: [1, 1.1, 0.96, 1], times: [0, 0.35, 0.7, 1] },
    origin: [12, 12],
    artwork: <circle cx="12" cy="12" r="10" />,
  },
  {
    motion: { rotate: [0, 90], scale: [1, 1.2, 1], duration: 0.5, instantReset: true },
    origin: [12, 12],
    artwork: <path d="M8 12h8M12 8v8" />,
  },
])
