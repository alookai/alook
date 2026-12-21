"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

export const FileImageIcon = createLayeredAnimatedIcon(["file-image"], [
  {
    motion: { scale: [1, 1.08, 0.98, 1], times: [0, 0.4, 0.75, 1] },
    origin: [12, 12],
    children: [
      {
        static: (
          <>
            <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
            <path d="M14 2v5a1 1 0 0 0 1 1h5" />
          </>
        ),
      },
      {
        motion: { scale: [1, 1.35, 0.9, 1], times: [0, 0.35, 0.7, 1] },
        origin: [10, 12],
        artwork: <circle cx="10" cy="12" r="2" />,
      },
      { static: <path d="m20 17-1.296-1.296a2.41 2.41 0 0 0-3.408 0L9 22" /> },
    ],
  },
])
