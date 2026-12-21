"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const FolderLockIcon = createLayeredAnimatedIcon(["folder-lock"], [
  {
    motion: { y: [0, -1.2, 0.4, 0], times: [0, 0.35, 0.7, 1] },
    artwork: <path d="M10 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v2.5" />,
  },
  {
    motion: { y: [0, -2, 0.5, 0], duration: 0.7, times: [0, 0.45, 0.72, 1], delay: 0.1 },
    artwork: <path d="M20 17v-2a2 2 0 1 0-4 0v2" />,
  },
  {
    motion: { scaleY: [1, 1, 0.88, 1], duration: 0.7, times: [0, 0.45, 0.72, 1], delay: 0.1 },
    origin: [18, 22],
    artwork: <rect width="8" height="5" x="14" y="17" rx="1" />,
  },
])
