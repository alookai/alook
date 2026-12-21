"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const HEAD_BASE = { x: [0, 1, -0.2, 0], scale: [1, 1.15, 0.97, 1], times: [0, 0.35, 0.7, 1] }

export const ShuffleIcon = createLayeredAnimatedIcon(["shuffle"], [
  { motion: { ...HEAD_BASE, delay: 0.12 }, origin: [22, 18], artwork: <path d="m18 14 4 4-4 4" /> },
  { motion: HEAD_BASE, origin: [22, 6], artwork: <path d="m18 2 4 4-4 4" /> },
  {
    static: (
      <>
        <path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22" />
        <path d="M2 6h1.972a4 4 0 0 1 3.6 2.2" />
        <path d="M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45" />
      </>
    ),
  },
])
