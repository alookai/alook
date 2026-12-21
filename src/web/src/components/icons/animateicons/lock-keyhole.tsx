"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const LockKeyholeIcon = createLayeredAnimatedIcon(["lock-keyhole"], [
  {
    motion: { x: [0, -3, 3, -3, 0], rotate: [0, -2, 2, -2, 0], duration: 0.55 },
    origin: [12, 12],
    children: [
      { motion: { scale: [1, 1.5, 1], duration: 0.4, delay: 0.1 }, origin: [12, 16], artwork: <circle cx="12" cy="16" r="1" /> },
      { static: <><rect x="3" y="10" width="18" height="12" rx="2" /><path d="M7 10V7a5 5 0 0 1 10 0v3" /></> },
    ],
  },
])
