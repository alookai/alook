"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const CircleDotIcon = createLayeredAnimatedIcon(["circle-dot"], [
  {
    motion: { scale: [1, 0.92, 1.03, 1], duration: 0.5, times: [0, 0.35, 0.7, 1] },
    origin: [12, 12],
    artwork: <circle cx="12" cy="12" r="10" />,
  },
  {
    motion: { scale: [1, 0, 2.2, 1], duration: 0.5, ease: "easeOut", times: [0, 0.25, 0.65, 1] },
    origin: [12, 12],
    artwork: <circle cx="12" cy="12" r="1" />,
  },
])
