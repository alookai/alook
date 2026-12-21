"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const DOTS: readonly [number, number][] = [[6.5, 12.5], [8.5, 7.5], [13.5, 6.5], [17.5, 10.5]]

export const PaletteIcon = createLayeredAnimatedIcon(["palette"], [
  {
    motion: { rotate: [0, -10, 8, -4, 0], duration: 0.8 },
    origin: [12, 12],
    children: [
      { static: <path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z" /> },
      ...DOTS.map(([cx, cy], index) => ({
        motion: { scale: [1, 0, 1.8, 1], duration: 0.4, ease: "easeOut" as const, times: [0, 0.2, 0.6, 1], delay: index * 0.08 },
        origin: [cx, cy] as const,
        artwork: <circle cx={cx} cy={cy} r=".5" fill="currentColor" />,
      })),
    ],
  },
])
