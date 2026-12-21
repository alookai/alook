"use client"
import { createLayeredAnimatedIcon } from "../animated-icon"

const TIMES = [0, 0.35, 0.7, 1]

export const CodeXmlIcon = createLayeredAnimatedIcon(["code-xml", "code-2"], [
  { motion: { x: [0, 1, -0.3, 0], times: TIMES }, artwork: <path d="m18 16 4-4-4-4" /> },
  { motion: { x: [0, -1, 0.3, 0], times: TIMES }, artwork: <path d="m6 8-4 4 4 4" /> },
  { motion: { rotate: [0, 10, -3, 0], times: TIMES }, origin: [12, 12], artwork: <path d="m14.5 4-5 16" /> },
])
