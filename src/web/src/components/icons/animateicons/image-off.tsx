"use client"
import { createSlashOffAnimatedIcon } from "../animated-icon"

export const ImageOffIcon = createSlashOffAnimatedIcon(
  ["image-off"],
  <>
    <path d="M10.41 10.41a2 2 0 1 1-2.83-2.83" />
    <line x1="13.5" x2="6" y1="13.5" y2="21" />
    <line x1="18" x2="21" y1="12" y2="15" />
    <path d="M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59" />
    <path d="M21 15V5a2 2 0 0 0-2-2H9" />
  </>,
  undefined,
  { bodyOpacity: 0.4, dashOffset: 29, dashArray: "29", slashLine: [2, 22, 2, 22] },
)
