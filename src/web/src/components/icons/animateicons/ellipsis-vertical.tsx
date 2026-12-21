"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const EllipsisVerticalIcon = createLayeredAnimatedIcon(
  ["ellipsis-vertical", "more-vertical"],
  [5, 12, 19].map((cy, index) => ({
    motion: { x: [0, -3, 0], duration: 0.55, delay: index * 0.12 },
    artwork: <circle cx="12" cy={cy} r="1" />,
  })),
)
