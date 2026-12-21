"use client"
import { createScaleAnimatedIcon } from "../animated-icon"

export const ListFilterIcon = createScaleAnimatedIcon(["list-filter"], {
  scaleX: [1, 0.35, 1],
  opacity: [1, 0.6, 1],
  duration: 0.5,
  items: [
    { artwork: <path d="M2 5h20" />, origin: [12, 5], delay: 0 },
    { artwork: <path d="M6 12h12" />, origin: [12, 12], delay: 0.1 },
    { artwork: <path d="M9 19h6" />, origin: [12, 19], delay: 0.2 },
  ],
})
