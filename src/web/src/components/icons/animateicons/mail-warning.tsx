"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const MailWarningIcon = createLayeredAnimatedIcon(["mail-exclamation-point", "mail-warning", "mail-alert"], [
  { static: <path d="M22 10.5V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h12.5" /> },
  {
    motion: { scaleY: [1, -0.8, -0.8, 1], duration: 0.8, times: [0, 0.4, 0.65, 1] },
    origin: [12, 7],
    artwork: <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />,
  },
  {
    motion: { rotate: [0, -14, 12, -6, 0], delay: 0.2 },
    origin: [20, 18],
    artwork: <><path d="M20 14v4" /><path d="M20 22v.01" /></>,
  },
])
