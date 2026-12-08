"use client"

import { useEffect } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import {
  sceneDurationMs,
  type LandingScene,
} from "@/components/home/landing-shell-motion-timeline"

export function useSignInGallery(scenes: readonly { scene: LandingScene }[]) {
  const [active, setActive] = useAtom(useCreateAtom(0))
  const reducedMotion = useReducedMotion()
  const activeScene = scenes[active].scene

  useEffect(() => {
    if (reducedMotion) return
    const timeout = window.setTimeout(() => {
      setActive((index) => (index + 1) % scenes.length)
    }, sceneDurationMs(activeScene))
    return () => window.clearTimeout(timeout)
  }, [activeScene, reducedMotion, scenes.length, setActive])

  return { active, setActive }
}
