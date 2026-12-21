"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const SmileIcon = createLayeredAnimatedIcon(["smile"], [
  {
    motion: { scale: [1, 1.07, 1], rotate: [0, -5, 4, 0], duration: 0.45 },
    origin: [12, 12],
    artwork: (
      <>
        <circle cx="12" cy="12" r="10" />
        <path d="M16.472 15a6 6 0 01-8.943 0" />
        <path d="M9 10V9" />
        <path d="M15 10V9" />
      </>
    ),
  },
])
