"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const EyeIcon = createLayeredAnimatedIcon(["eye"], [
  {
    motion: { scaleY: [1, 1, 0.2, 1], duration: 0.9, times: [0, 0.45, 0.72, 1] },
    origin: [12, 12],
    children: [
      { static: <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" /> },
      { motion: { x: [0, -2.5, 2.5, 0], duration: 0.45, times: [0, 0.3, 0.7, 1] }, artwork: <circle cx="12" cy="12" r="3" /> },
    ],
  },
])
