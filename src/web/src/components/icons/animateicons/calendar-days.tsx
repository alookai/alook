"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const RING_MOTION = { y: [0, 1.6, -0.3, 0], times: [0, 0.4, 0.75, 1] }
const DAY_COORDS: readonly [number, number][] = [[8, 13], [12, 13], [16, 13], [8, 17], [12, 17], [16, 17]]

export const CalendarDaysIcon = createLayeredAnimatedIcon(["calendar-days"], [
  { motion: RING_MOTION, artwork: <path d="M8 2v3" /> },
  { motion: RING_MOTION, artwork: <path d="M16 2v3" /> },
  { static: <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18" /></> },
  ...DAY_COORDS.map(([x, y], index) => ({
    motion: { scale: [1, 1.7, 1], duration: 0.45, delay: 0.1 + index * 0.07 },
    origin: [x, y] as const,
    artwork: <path d={`M${x} ${y}h.01`} />,
  })),
])
