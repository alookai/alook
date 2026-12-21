"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const ImagePlusIcon = createLayeredAnimatedIcon(["image-plus"], [
  {
    motion: { rotate: [0, 90], scale: [1, 1.2, 1], duration: 0.5, instantReset: true },
    origin: [19, 5],
    artwork: <path d="M16 5h6M19 2v6" />,
  },
  {
    static: (
      <>
        <path d="M21 11.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7.5" />
        <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
      </>
    ),
  },
  {
    motion: { scale: [1, 1.35, 0.9, 1], times: [0, 0.35, 0.7, 1], delay: 0.1 },
    origin: [9, 9],
    artwork: <circle cx="9" cy="9" r="2" />,
  },
])
