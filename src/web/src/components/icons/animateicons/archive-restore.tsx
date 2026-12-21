"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const ArchiveRestoreIcon = createLayeredAnimatedIcon(["archive-restore"], [
  { motion: { y: [0, -1.5, 0], duration: 0.45 }, artwork: <rect width="20" height="5" x="2" y="3" rx="1" /> },
  { static: <><path d="M4 8v11a2 2 0 0 0 2 2h2" /><path d="M20 8v11a2 2 0 0 1-2 2h-2" /></> },
  {
    motion: { y: [0, -2, 0], duration: 0.45, ease: "easeOut" },
    artwork: <><path d="m9 15 3-3 3 3" /><path d="M12 12v9" /></>,
  },
])
