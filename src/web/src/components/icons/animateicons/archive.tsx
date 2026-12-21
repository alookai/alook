"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const ArchiveIcon = createLayeredAnimatedIcon(["archive"], [
  {
    motion: { rotate: [0, -6, 2, 0], times: [0, 0.4, 0.75, 1] },
    origin: [2, 8],
    artwork: <rect width="20" height="5" x="2" y="3" rx="1" />,
  },
  {
    motion: { scaleY: [1, 1, 0.94, 1], ease: "easeOut", times: [0, 0.55, 0.75, 1] },
    origin: [12, 21],
    artwork: <><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" /><path d="M10 12h4" /></>,
  },
])
