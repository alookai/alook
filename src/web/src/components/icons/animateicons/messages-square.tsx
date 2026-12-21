"use client"
import { createScaleAnimatedIcon } from "../animated-icon"

export const MessagesSquareIcon = createScaleAnimatedIcon(["messages-square"], {
  scale: [1, 0.85, 1.08, 1],
  duration: 0.55,
  times: [0, 0.35, 0.7, 1],
  items: [
    { artwork: <path d="M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />, origin: [9, 7], delay: 0 },
    { artwork: <path d="M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1" />, origin: [15, 14], delay: 0.25 },
  ],
})
