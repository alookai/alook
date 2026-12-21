"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const XIcon = createRotateAnimatedIcon(["x"], {
  rotate: [0, 90],
  scale: [1, 1.2, 1],
  duration: 0.5,
  instantReset: true,
  paths: ["M18 6 6 18", "m6 6 12 12"],
})
