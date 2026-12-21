"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const PlusIcon = createRotateAnimatedIcon(["plus"], {
  rotate: [0, 90],
  scale: [1, 1.2, 1],
  duration: 0.5,
  instantReset: true,
  paths: ["M5 12h14M12 5v14"],
})
