"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const MinusIcon = createRotateAnimatedIcon(["minus"], {
  rotate: [0, 180],
  scale: [1, 0.7, 1],
  duration: 0.5,
  instantReset: true,
  paths: ["M5 12h14"],
})
