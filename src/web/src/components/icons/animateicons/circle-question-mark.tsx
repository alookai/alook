"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const CircleQuestionMarkIcon = createLayeredAnimatedIcon(["circle-question-mark", "help-circle", "circle-help"], [
  {
    motion: { scale: [1, 1.1, 0.96, 1], times: [0, 0.35, 0.7, 1] },
    origin: [12, 12],
    artwork: <circle cx="12" cy="12" r="10" />,
  },
  {
    motion: { rotate: [0, -12, 10, -4, 0], duration: 0.7 },
    origin: [12, 13],
    artwork: <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />,
  },
  {
    motion: { y: [0, -1.5, 0.44999999999999996, 0], times: [0, 0.35, 0.7, 1], delay: 0.1 },
    artwork: <path d="M12 17h.01" />,
  },
])
