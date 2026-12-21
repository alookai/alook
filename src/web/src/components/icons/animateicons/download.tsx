"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const DownloadIcon = createLayeredAnimatedIcon(["download"], [
  {
    motion: { y: [0, 4, -4, 0], opacity: [1, 0, 0, 1], duration: 0.8, times: [0, 0.4, 0.5, 1] },
    artwork: <><path d="M12 15V3" /><path d="m7 10 5 5 5-5" /></>,
  },
  {
    motion: { y: [0, 0, 1, 0], duration: 0.8, times: [0, 0.75, 0.9, 1] },
    artwork: <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />,
  },
])
