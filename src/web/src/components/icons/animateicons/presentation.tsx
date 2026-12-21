"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const PresentationIcon = createLayeredAnimatedIcon(["presentation"], [
  {
    motion: { rotate: [0, -3, 2.5, -1, 0], duration: 0.7 },
    origin: [12, 16],
    artwork: <><path d="M2 3h20" /><path d="M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3" /></>,
  },
  {
    motion: { scaleX: [1, 1.15, 0.97, 1], times: [0, 0.35, 0.7, 1], delay: 0.05 },
    origin: [12, 16],
    artwork: <path d="m7 21 5-5 5 5" />,
  },
])
