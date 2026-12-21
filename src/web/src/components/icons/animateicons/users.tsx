"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const TIMES = [0, 0.35, 0.7, 1]

export const UsersIcon = createLayeredAnimatedIcon(["users"], [
  { static: <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /> },
  { motion: { y: [0, -1.2, 0.4, 0], times: TIMES, delay: 0.1 }, artwork: <path d="M16 3.128a4 4 0 0 1 0 7.744" /> },
  { static: <path d="M22 21v-2a4 4 0 0 0-3-3.87" /> },
  { motion: { y: [0, -1.5, 0.5, 0], times: TIMES }, artwork: <circle cx="9" cy="7" r="4" /> },
])
