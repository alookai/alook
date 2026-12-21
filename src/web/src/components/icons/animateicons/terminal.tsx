"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const TerminalIcon = createLayeredAnimatedIcon(["terminal"], [
  { motion: { opacity: [1, 0.1, 1, 0.1, 1], duration: 0.7, delay: 0.15 }, artwork: <path d="M12 19h8" /> },
  { motion: { x: [0, 2, -0.4, 0], duration: 0.5, times: [0, 0.4, 0.75, 1] }, artwork: <path d="m4 17 6-6-6-6" /> },
])
