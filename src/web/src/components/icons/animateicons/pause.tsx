"use client"
import { createScaleAnimatedIcon } from "../animated-icon"

export const PauseIcon = createScaleAnimatedIcon(["pause"], {
  scaleY: [1, 0.55, 1],
  duration: 0.5,
  items: [
    { artwork: <rect x="14" y="3" width="5" height="18" rx="1" />, origin: [16.5, 12], delay: 0.15 },
    { artwork: <rect x="5" y="3" width="5" height="18" rx="1" />, origin: [7.5, 12], delay: 0 },
  ],
})
