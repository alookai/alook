"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const Link2Icon = createLayeredAnimatedIcon(["link-2"], [
  { motion: { x: [0, -1.5, 0], duration: 0.4 }, artwork: <path d="M9 17H7A5 5 0 0 1 7 7h2" /> },
  { motion: { x: [0, 1.5, 0], duration: 0.4 }, artwork: <path d="M15 7h2a5 5 0 1 1 0 10h-2" /> },
  { static: <line x1="8" x2="16" y1="12" y2="12" /> },
])
