"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const HighlighterIcon = createRotateAnimatedIcon(["highlighter"], {
  rotate: [0, 10, -6, 4, 0],
  duration: 0.8,
  origin: [5, 19],
  paths: [
    "m9 11-6 6v3h9l3-3",
    "m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4",
  ],
})
