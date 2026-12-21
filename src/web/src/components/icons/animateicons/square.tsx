"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const SquareIcon = createRotateAnimatedIcon(["square"], {
  rotate: [0, 90],
  scale: [1, 0.8, 1],
  y: [0, -1, 0],
  instantReset: true,
  artwork: <rect width="18" height="18" x="3" y="3" rx="2" />,
})
