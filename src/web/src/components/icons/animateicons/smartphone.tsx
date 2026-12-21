"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const SmartphoneIcon = createLayeredAnimatedIcon(["smartphone"], [
  {
    motion: { x: [0, -1, 1, -0.5, 0], rotate: [0, -4, 4, -2, 0] },
    origin: [12, 12],
    children: [
      { static: <rect width="14" height="20" x="5" y="2" rx="2" ry="2" /> },
      {
        motion: { scale: [1, 1.6, 0.9, 1], duration: 0.5, times: [0, 0.35, 0.7, 1] },
        origin: [12, 18],
        artwork: <path d="M12 18h.01" />,
      },
    ],
  },
])
