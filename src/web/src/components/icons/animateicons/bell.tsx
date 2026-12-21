"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const BellIcon = createLayeredAnimatedIcon(["bell"], [
  {
    motion: { rotate: [0, -12, 10.2, -6, 3, 0], duration: 1.1 },
    origin: "top center",
    children: [
      { motion: { x: [0, 1.7, -1.4, 0.8, -0.4, 0], duration: 1.1 }, artwork: <path d="M10.268 21a2 2 0 0 0 3.464 0" /> },
      { static: <path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" /> },
    ],
  },
])
