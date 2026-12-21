"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const SmilePlusIcon = createLayeredAnimatedIcon(["smile-plus"], [
  {
    motion: { scale: [1, 1.05, 1], duration: 0.4 },
    origin: [12, 12],
    artwork: (
      <>
        <path d="M13.267 2.08a10 10 0 108.653 8.653" />
        <path d="M16.472 15a6 6 0 01-8.943 0" />
        <path d="M9 10V9" />
        <path d="M15 10V9" />
      </>
    ),
  },
  {
    motion: { scale: [1, 1.2, 1], rotate: [0, 90], duration: 0.4, ease: "easeOut" },
    origin: [19, 5],
    artwork: <><path d="M16 5h6" /><path d="M19 2v6" /></>,
  },
])
