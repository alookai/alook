"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const TrashIcon = createLayeredAnimatedIcon(["trash", "trash-2"], [
  {
    motion: { y: [0, 0, 1, 0], scaleY: [1, 1, 0.94, 1], duration: 0.9, times: [0, 0.55, 0.75, 1], ease: "easeOut" },
    origin: [12, 22],
    artwork: <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />,
  },
  {
    motion: { rotate: [0, -24, -24, 0], duration: 0.9, times: [0, 0.2, 0.55, 1] },
    origin: [3, 6],
    artwork: <><path d="M3 6h18" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></>,
  },
])
