"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const TIMES = [0, 0.35, 0.7, 1]

export const Maximize2Icon = createLayeredAnimatedIcon(["maximize-2"], [
  {
    motion: { x: [0, 1.5, -0.3, 0], y: [0, -1.5, 0.3, 0], times: TIMES },
    artwork: <><path d="M15 3h6v6" /><path d="m21 3-7 7" /></>,
  },
  {
    motion: { x: [0, -1.5, 0.3, 0], y: [0, 1.5, -0.3, 0], times: TIMES },
    artwork: <><path d="m3 21 7-7" /><path d="M9 21H3v-6" /></>,
  },
])
