"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const RAYS = [
  "M12 2v2",
  "M12 20v2",
  "m4.93 4.93 1.41 1.41",
  "m17.66 17.66 1.41 1.41",
  "M2 12h2",
  "M20 12h2",
  "m6.34 17.66-1.41 1.41",
  "m19.07 4.93-1.41 1.41",
]

export const SunIcon = createLayeredAnimatedIcon(["sun"], [
  {
    motion: { rotate: [0, 14, -6, 0], duration: 0.8, times: [0, 0.4, 0.75, 1] },
    origin: [12, 12],
    children: [
      { motion: { scale: [1, 1.18, 1], duration: 0.8 }, artwork: <circle cx="12" cy="12" r="4" /> },
      { motion: { opacity: [1, 0.7, 1], duration: 0.8 }, artwork: RAYS.map((d) => <path key={d} d={d} />) },
    ],
  },
])
