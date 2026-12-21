"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const MessageSquareLockIcon = createLayeredAnimatedIcon(["message-square-lock"], [
  {
    motion: { scale: [1, 0.7, 1.05, 1], duration: 0.65, times: [0, 0.35, 0.75, 1] },
    origin: [4, 20],
    children: [
      { static: <path d="M22 8.5V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v16.286a.71.71 0 0 0 1.212.502l2.202-2.202A2 2 0 0 1 6.828 19H10" /> },
      {
        motion: { y: [0, -2, 0.5, 0], duration: 0.7, times: [0, 0.45, 0.72, 1], delay: 0.1 },
        artwork: <path d="M20 15v-2a2 2 0 0 0-4 0v2" />,
      },
      {
        motion: { scaleY: [1, 1, 0.88, 1], duration: 0.7, times: [0, 0.45, 0.72, 1], delay: 0.1 },
        origin: [18, 20],
        artwork: <rect x="14" y="15" width="8" height="5" rx="1" />,
      },
    ],
  },
])
