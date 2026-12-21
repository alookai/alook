"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const Link2OffIcon = createNudgeAnimatedIcon(["link-2-off"], {
  x: [0, -1.5, 1.5, 0],
  duration: 0.4,
  artwork: (
    <>
      <path d="M9 17H7A5 5 0 0 1 7 7" />
      <path d="M15 7h2a5 5 0 0 1 4 8" />
      <line x1="8" x2="12" y1="12" y2="12" />
      <line x1="2" x2="22" y1="2" y2="22" />
    </>
  ),
})
