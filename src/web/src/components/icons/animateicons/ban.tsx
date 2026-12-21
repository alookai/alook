"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const BanIcon = createRotateAnimatedIcon(["ban"], {
  rotate: [0, -16, 12, -6, 0],
  duration: 0.7,
  staticBefore: <circle cx="12" cy="12" r="10" />,
  paths: ["M4.929 4.929 19.07 19.071"],
})
