"use client"
import { createRotateAnimatedIcon } from "../animated-icon"

export const LoaderCircleIcon = createRotateAnimatedIcon(["loader-circle", "loader-2"], {
  rotate: [0, 360],
  duration: 0.9,
  instantReset: true,
  paths: ["M21 12a9 9 0 1 1-6.219-8.56"],
})
