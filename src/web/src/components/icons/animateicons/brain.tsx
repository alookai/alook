"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const BrainIcon = createLayeredAnimatedIcon(["brain"], [
  {
    motion: { scale: [1, 1.06, 0.97, 1], duration: 0.7, times: [0, 0.35, 0.7, 1] },
    origin: [12, 12],
    children: [
      { static: <path d="M12 18V5" /> },
      {
        motion: { scale: [1, 1.4, 1], duration: 0.5, delay: 0.15 },
        origin: [12, 11],
        artwork: <path d="M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4" />,
      },
      {
        static: (
          <>
            <path d="M17.598 6.5A3 3 0 1 0 12 5a3 3 0 1 0-5.598 1.5" />
            <path d="M17.997 5.125a4 4 0 0 1 2.526 5.77" />
            <path d="M18 18a4 4 0 0 0 2-7.464" />
            <path d="M19.967 17.483A4 4 0 1 1 12 18a4 4 0 1 1-7.967-.517" />
            <path d="M6 18a4 4 0 0 1-2-7.464" />
            <path d="M6.003 5.125a4 4 0 0 0-2.526 5.77" />
          </>
        ),
      },
    ],
  },
])
