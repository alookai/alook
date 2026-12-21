"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const TIMES = [0, 0.35, 0.7, 1]

export const UserIcon = createLayeredAnimatedIcon(["user"], [
  { motion: { scaleY: [1, 0.88, 1.04, 1], times: TIMES }, origin: [12, 21], artwork: <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" /> },
  { motion: { y: [0, -1.5, 0.5, 0], times: TIMES }, artwork: <circle cx="12" cy="7" r="4" /> },
])
