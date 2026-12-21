"use client"
import { createScaleAnimatedIcon } from "../animated-icon"

export const InboxIcon = createScaleAnimatedIcon(["inbox"], {
  scaleY: [1, 1.7, 0.9, 1],
  times: [0, 0.35, 0.7, 1],
  artwork: <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />,
  staticAfter: <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />,
})
