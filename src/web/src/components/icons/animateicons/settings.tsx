"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const SettingsIcon = createLayeredAnimatedIcon(["settings"], [
  {
    motion: { rotate: [0, 30, -6, 0], scale: [1, 1.05, 1.02, 1], duration: 0.9, times: [0, 0.4, 0.75, 1] },
    origin: [12, 12],
    artwork: <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" />,
  },
  {
    motion: { scale: [1, 1.25, 0.9, 1], times: [0, 0.35, 0.7, 1] },
    origin: [12, 12],
    artwork: <circle cx="12" cy="12" r="3" />,
  },
])
