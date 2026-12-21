"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const EYE_MOTION = { scaleY: [1, 0.1, 0.1, 1], duration: 0.8, times: [0, 0.33, 0.67, 1] }

export const BotIcon = createLayeredAnimatedIcon(["bot"], [
  {
    motion: { y: [0, -1.5, 0, -0.75, 0], duration: 0.8 },
    children: [
      { motion: { rotate: [0, -16, 12, -6, 0], duration: 0.8 }, origin: [12, 8], artwork: <path d="M12 8V4H8" /> },
      { static: <><rect width="16" height="12" x="4" y="8" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" /></> },
      { motion: EYE_MOTION, origin: [15, 14], artwork: <path d="M15 13v2" /> },
      { motion: EYE_MOTION, origin: [9, 14], artwork: <path d="M9 13v2" /> },
    ],
  },
])
