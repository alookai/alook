"use client"
import { createNudgeAnimatedIcon } from "../animated-icon"

export const FolderIcon = createNudgeAnimatedIcon(["folder"], {
  y: [0, -1.2, 0.4, 0],
  times: [0, 0.35, 0.7, 1],
  paths: ["M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"],
  animateOnPath: true,
})
