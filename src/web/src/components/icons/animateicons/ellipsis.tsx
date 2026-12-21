"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const EllipsisIcon = createLayeredAnimatedIcon(
  ["ellipsis", "more-horizontal"],
  [5, 12, 19].map((cx, index) => ({
    motion: { y: [0, -3, 0], duration: 0.55, delay: index * 0.12 },
    artwork: <circle cx={cx} cy="12" r="1" />,
  })),
)
