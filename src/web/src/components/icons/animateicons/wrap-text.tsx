"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const WrapTextIcon = createLayeredAnimatedIcon(["text-wrap", "wrap-text"], [
  { motion: { x: [0, -1.5, 0.4, 0], times: [0, 0.35, 0.7, 1] }, artwork: <path d="m16 16-3 3 3 3" /> },
  { static: <path d="M3 12h14.5a1 1 0 0 1 0 7H13" /> },
  { motion: { scaleX: [1, 1.3, 1], duration: 0.5, delay: 0.1 }, origin: [3, 19], artwork: <path d="M3 19h6" /> },
  { static: <path d="M3 5h18" /> },
])
