"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const TIMES = [0, 0.35, 0.7, 1]

export const UserRoundIcon = createLayeredAnimatedIcon(["user-round", "user-2"], [
  { motion: { y: [0, -1.5, 0.5, 0], times: TIMES }, artwork: <circle cx="12" cy="8" r="5" /> },
  { motion: { scaleY: [1, 0.88, 1.04, 1], times: TIMES }, origin: [12, 21], artwork: <path d="M20 21a8 8 0 0 0-16 0" /> },
])
