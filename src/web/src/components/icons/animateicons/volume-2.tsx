"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const TIMES = [0, 0.35, 0.7, 1]

export const Volume2Icon = createLayeredAnimatedIcon(["volume-2"], [
  {
    motion: { scale: [1, 1.1, 0.96, 1], times: TIMES },
    origin: [6.5, 12],
    artwork: <path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" />,
  },
  { motion: { x: [0, 1.5, -0.4, 0], times: TIMES, delay: 0.1 }, artwork: <path d="M16 9a5 5 0 0 1 0 6" /> },
  { motion: { x: [0, 0.9, -0.3, 0], times: TIMES, delay: 0.2 }, artwork: <path d="M19.364 18.364a9 9 0 0 0 0-12.728" /> },
])
