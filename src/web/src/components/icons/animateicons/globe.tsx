"use client"
import { createScaleAnimatedIcon } from "../animated-icon"

export const GlobeIcon = createScaleAnimatedIcon(["globe"], {
  scaleX: [1, -1, 1],
  duration: 0.9,
  staticBefore: <circle cx="12" cy="12" r="10" />,
  paths: ["M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"],
  staticAfter: <path d="M2 12h20" />,
})
