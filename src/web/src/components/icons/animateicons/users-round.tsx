"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const TIMES = [0, 0.35, 0.7, 1]

export const UsersRoundIcon = createLayeredAnimatedIcon(["users-round", "users-2"], [
  { static: <path d="M18 21a8 8 0 0 0-16 0" /> },
  { motion: { y: [0, -1.5, 0.5, 0], times: TIMES }, artwork: <circle cx="10" cy="8" r="5" /> },
  { motion: { y: [0, -1.2, 0.4, 0], times: TIMES, delay: 0.1 }, artwork: <path d="M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3" /> },
])
