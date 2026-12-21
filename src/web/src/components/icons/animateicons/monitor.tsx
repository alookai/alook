"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const MonitorIcon = createRotateAnimatedIcon(["monitor"], {
  rotate: [0, -5, 4, -2, 0],
  duration: 0.7,
  origin: [12, 17],
  artwork: <rect width="20" height="14" x="2" y="3" rx="2" />,
  staticAfter: (
    <>
      <line x1="8" x2="16" y1="21" y2="21" />
      <line x1="12" x2="12" y1="17" y2="21" />
    </>
  ),
})
