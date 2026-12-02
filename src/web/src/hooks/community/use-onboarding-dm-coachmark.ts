"use client"

import { useEffect, useState } from "react"
import { useSelector } from "@tanstack/react-store"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { tid } from "@/lib/community/testids"
import { useCommunityRuntime } from "@/stores/community/runtime"

export type OnboardingDmCoachmarkRect = {
  vw: number
  vh: number
  left: number
  top: number
  width: number
  height: number
}

const EXIT_MS = 300

export function useOnboardingDmCoachmark(dmId: string) {
  const runtime = useCommunityRuntime()
  const coachmark = useSelector(runtime.ui, (state) => state.onboardingDmCoachmark)
  const active = coachmark?.dmId === dmId ? coachmark : null
  const reducedMotion = useReducedMotion()
  const [rect, setRect] = useState<OnboardingDmCoachmarkRect | null>(null)
  const [exitingDmId, setExitingDmId] = useState<string | null>(null)
  const exiting = active !== null && exitingDmId === active.dmId

  useEffect(() => {
    if (!active) return
    let raf = 0

    const measure = () => {
      const footer = document.querySelector<HTMLElement>('[data-onboarding-target="dm-composer"]')
      const target = footer?.querySelector<HTMLElement>(`[data-testid="${tid.channelComposerShell}"]`) ?? footer
      if (!target) {
        setRect(null)
        return
      }
      const box = target.getBoundingClientRect()
      if (box.width < 80 || box.height < 28) {
        setRect(null)
        return
      }
      setRect({
        vw: window.innerWidth,
        vh: window.innerHeight,
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
      })
    }

    const schedule = () => {
      window.cancelAnimationFrame(raf)
      raf = window.requestAnimationFrame(measure)
    }

    schedule()
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null
    ro?.observe(document.body)
    window.addEventListener("resize", schedule, { passive: true })

    const dismiss = () => setExitingDmId(active.dmId)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss()
    }
    const onInput = (event: Event) => {
      const target = event.target as HTMLElement | null
      if (target?.closest?.('[data-onboarding-target="dm-composer"]')) dismiss()
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest?.('[data-onboarding-target="dm-composer"]')) dismiss()
    }

    document.addEventListener("keydown", onKeyDown)
    document.addEventListener("input", onInput)
    document.addEventListener("pointerdown", onPointerDown)

    return () => {
      window.cancelAnimationFrame(raf)
      ro?.disconnect()
      window.removeEventListener("resize", schedule)
      document.removeEventListener("keydown", onKeyDown)
      document.removeEventListener("input", onInput)
      document.removeEventListener("pointerdown", onPointerDown)
    }
  }, [active])

  useEffect(() => {
    if (!exiting || !active) return
    const timer = window.setTimeout(() => {
      runtime.ui.actions.setOnboardingDmCoachmark(null)
    }, reducedMotion ? 0 : EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [exiting, active, reducedMotion, runtime])

  return { active, rect, exiting }
}
