"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const UserMinusIcon = createLayeredAnimatedIcon(["user-minus"], [
  { static: <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /> },
  { motion: { y: [0, -1.5, 0.5, 0], times: [0, 0.35, 0.7, 1] }, artwork: <circle cx="9" cy="7" r="4" /> },
  {
    motion: { rotate: [0, 180], scale: [1, 0.7, 1], duration: 0.5, instantReset: true },
    origin: [19, 11],
    artwork: <line x1="22" x2="16" y1="11" y2="11" />,
  },
])
