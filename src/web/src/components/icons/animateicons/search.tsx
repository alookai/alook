"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const SearchIcon = createLayeredAnimatedIcon(["search"], [
  {
    motion: { x: [0, 2, -2, 1, 0], y: [0, -1, 2, -1, 0], rotate: [0, 6, -6, 4, 0], duration: 1 },
    artwork: (
      <>
        <circle cx="11" cy="11" r="8" />
        <path d="m21 21-4.34-4.34" />
      </>
    ),
  },
])
