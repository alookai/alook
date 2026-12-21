"use client"
import { createScaleAnimatedIcon } from "../animated-icon"

export const FileIcon = createScaleAnimatedIcon(["file"], {
  scale: [1, 1.08, 0.98, 1],
  times: [0, 0.4, 0.75, 1],
  paths: [
    "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
    "M14 2v5a1 1 0 0 0 1 1h5",
  ],
})
