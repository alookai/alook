"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const CameraIcon = createLayeredAnimatedIcon(["camera"], [
  {
    motion: { scaleY: [1, 0.97, 1], duration: 0.35 },
    origin: [12, 13],
    artwork: <path d="M13.997 4a2 2 0 0 1 1.76 1.05l.486.9A2 2 0 0 0 18.003 7H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h1.997a2 2 0 0 0 1.759-1.048l.489-.904A2 2 0 0 1 10.004 4z" />,
  },
  {
    motion: { scale: [1, 0.6, 1.15, 1], duration: 0.7, times: [0, 0.35, 0.7, 1] },
    origin: [12, 13],
    artwork: <circle cx="12" cy="13" r="3" />,
  },
])
