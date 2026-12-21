"use client"
import { createScaleAnimatedIcon } from "../animated-icon"

export const MessageSquareIcon = createScaleAnimatedIcon(["message-square"], {
  scale: [1, 0.7, 1.05, 1],
  duration: 0.65,
  times: [0, 0.35, 0.75, 1],
  origin: [4, 20],
  paths: ["M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"],
})
