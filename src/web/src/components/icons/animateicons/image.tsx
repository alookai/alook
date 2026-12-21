"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const ImageIcon = createLayeredAnimatedIcon(["image"], [
  { static: <rect width="18" height="18" x="3" y="3" rx="2" ry="2" /> },
  {
    motion: { scale: [1, 1.35, 0.9, 1], times: [0, 0.35, 0.7, 1] },
    origin: [9, 9],
    artwork: <circle cx="9" cy="9" r="2" />,
  },
  {
    motion: { scaleY: [1, 1.15, 0.97, 1], times: [0, 0.35, 0.7, 1], delay: 0.08 },
    origin: [12, 21],
    artwork: <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />,
  },
])
