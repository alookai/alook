"use client"

import { useEffect, useId, useRef, type RefObject } from "react"
import { publicTid } from "@/lib/public-testids"
import { cn } from "@/lib/utils"
import {
  ALOOK_LOGO_BACKGROUND_FACES,
  ALOOK_LOGO_CLIP_RX,
  ALOOK_LOGO_ORANGE_PATHS,
  ALOOK_LOGO_VIEW_BOX,
} from "./alook-logo-mark"

export const REVEAL_MATRIX = [0.82598, 0, 0, 0.82599, 194.784, 194.424] as const
export const MOTION_OFFSETS = [0, 0.55, 0.73, 0.88, 1] as const
export const ENTER_PROGRESS = [0, 1.06, 0.975, 1.01, 1] as const
export const EXIT_PROGRESS = [1, -0.06, 0.025, -0.01, 0] as const
export const MOTION_DURATION_MS = 300

const segmentEasings = [
  cubicBezier(0.2, 0.8, 0.2, 1),
  cubicBezier(0.42, 0, 0.58, 1),
  cubicBezier(0.42, 0, 0.58, 1),
  cubicBezier(0, 0, 0.58, 1),
]

export function transformForProgress(progress: number) {
  const [targetA, , , targetD, targetE, targetF] = REVEAL_MATRIX
  const a = 1 + (targetA - 1) * progress
  const d = 1 + (targetD - 1) * progress
  return `matrix(${formatNumber(a)} 0 0 ${formatNumber(d)} ${formatNumber(targetE * progress)} ${formatNumber(targetF * progress)})`
}

export function motionProgressAt(targetReveal: boolean, startProgress: number, elapsedMs: number) {
  if (elapsedMs >= MOTION_DURATION_MS) return targetReveal ? 1 : 0
  const points: number[] = targetReveal ? [...ENTER_PROGRESS] : [...EXIT_PROGRESS]
  points[0] = startProgress
  const elapsed = Math.max(0, elapsedMs) / MOTION_DURATION_MS
  let segment = MOTION_OFFSETS.length - 2
  for (let index = 0; index < MOTION_OFFSETS.length - 1; index += 1) {
    if (elapsed <= MOTION_OFFSETS[index + 1]) {
      segment = index
      break
    }
  }
  const fromOffset = MOTION_OFFSETS[segment]
  const toOffset = MOTION_OFFSETS[segment + 1]
  const local = (elapsed - fromOffset) / (toOffset - fromOffset)
  const eased = segmentEasings[segment](Math.max(0, Math.min(1, local)))
  return points[segment] + (points[segment + 1] - points[segment]) * eased
}

function formatNumber(value: number) {
  const rounded = Math.abs(value) < 0.000005 ? 0 : Number(value.toFixed(5))
  return String(rounded)
}

function cubicBezier(x1: number, y1: number, x2: number, y2: number) {
  const sample = (t: number, a1: number, a2: number) =>
    ((1 - 3 * a2 + 3 * a1) * t + (3 * a2 - 6 * a1)) * t * t + 3 * a1 * t
  const slope = (t: number, a1: number, a2: number) =>
    3 * (1 - 3 * a2 + 3 * a1) * t * t + 2 * (3 * a2 - 6 * a1) * t + 3 * a1

  return (x: number) => {
    let t = x
    for (let index = 0; index < 8; index += 1) {
      const currentSlope = slope(t, x1, x2)
      if (Math.abs(currentSlope) < 0.000001) break
      t -= (sample(t, x1, x2) - x) / currentSlope
    }
    if (t < 0 || t > 1) {
      let low = 0
      let high = 1
      t = x
      for (let index = 0; index < 12; index += 1) {
        if (sample(t, x1, x2) < x) low = t
        else high = t
        t = (low + high) / 2
      }
    }
    return sample(t, y1, y2)
  }
}

function useLogoMotion(
  svgRef: RefObject<SVGSVGElement | null>,
  foregroundRef: RefObject<SVGGElement | null>,
  characterOnly: boolean,
) {
  const frameRef = useRef<number | null>(null)
  const progressRef = useRef(0)
  const targetRef = useRef(false)

  useEffect(() => {
    const svg = svgRef.current
    const foreground = foregroundRef.current
    const trigger = svg?.closest("a, button") ?? svg?.parentElement
    if (!svg || !foreground || !trigger) return
    if (characterOnly) {
      progressRef.current = 0
      targetRef.current = false
      foreground.setAttribute("transform", transformForProgress(0))
      svg.dataset.state = "default"
      return
    }

    const expressions = [...svg.querySelectorAll<SVGGElement>('[data-part="expression"]')]
    const mobileQuery = window.matchMedia("(max-width: 639px)")
    const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)")
    let hovered = trigger.matches(":hover")
    let focused = trigger === document.activeElement

    const apply = (progress: number, state: "default" | "reveal" | "transitioning") => {
      progressRef.current = progress
      foreground.setAttribute("transform", transformForProgress(progress))
      for (const expression of expressions) {
        expression.setAttribute("opacity", formatNumber(Math.max(0, Math.min(1, progress))))
      }
      svg.dataset.state = state
    }

    const stop = () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }

    const setTarget = (reveal: boolean) => {
      const nextReveal = mobileQuery.matches ? false : reveal
      const direct = reducedMotionQuery.matches || mobileQuery.matches
      if (!direct && targetRef.current === nextReveal && frameRef.current !== null) return
      targetRef.current = nextReveal
      stop()
      const terminalProgress = nextReveal ? 1 : 0
      if (direct || Math.abs(progressRef.current - terminalProgress) < 0.00001) {
        apply(nextReveal ? 1 : 0, nextReveal ? "reveal" : "default")
        return
      }
      const startProgress = progressRef.current
      const startedAt = performance.now()
      const tick = (now: number) => {
        if (targetRef.current !== nextReveal) return
        const elapsed = now - startedAt
        const done = elapsed >= MOTION_DURATION_MS
        const progress = motionProgressAt(nextReveal, startProgress, elapsed)
        apply(progress, done ? (nextReveal ? "reveal" : "default") : "transitioning")
        if (!done) frameRef.current = requestAnimationFrame(tick)
        else frameRef.current = null
      }
      frameRef.current = requestAnimationFrame(tick)
    }

    const syncTarget = () => setTarget(hovered || focused)
    const onPointerEnter = () => { hovered = true; syncTarget() }
    const onPointerLeave = () => { hovered = false; syncTarget() }
    const onFocus = () => { focused = true; syncTarget() }
    const onBlur = () => { focused = false; syncTarget() }
    const onMediaChange = () => syncTarget()

    trigger.addEventListener("pointerenter", onPointerEnter)
    trigger.addEventListener("pointerleave", onPointerLeave)
    trigger.addEventListener("focus", onFocus)
    trigger.addEventListener("blur", onBlur)
    mobileQuery.addEventListener("change", onMediaChange)
    reducedMotionQuery.addEventListener("change", onMediaChange)
    syncTarget()

    return () => {
      stop()
      trigger.removeEventListener("pointerenter", onPointerEnter)
      trigger.removeEventListener("pointerleave", onPointerLeave)
      trigger.removeEventListener("focus", onFocus)
      trigger.removeEventListener("blur", onBlur)
      mobileQuery.removeEventListener("change", onMediaChange)
      reducedMotionQuery.removeEventListener("change", onMediaChange)
    }
  }, [characterOnly, foregroundRef, svgRef])
}

export function AnimatedAlookLogo({ className, characterOnly = false }: { className?: string; characterOnly?: boolean }) {
  const svgRef = useRef<SVGSVGElement>(null)
  const foregroundRef = useRef<SVGGElement>(null)
  const clipId = `alook-logo-${useId().replaceAll(":", "")}`
  useLogoMotion(svgRef, foregroundRef, characterOnly)

  return (
    <svg
      ref={svgRef}
      viewBox={ALOOK_LOGO_VIEW_BOX}
      fill="none"
      role="img"
      aria-label="Alook"
      data-testid={publicTid.alookLogo}
      data-state="default"
      className={cn("pointer-events-none select-none", className)}
    >
      <g clipPath={`url(#${clipId})`}>
        {ALOOK_LOGO_BACKGROUND_FACES.map(({ face, body, fill, expressions }) => (
          <g key={face} data-face={face} opacity={characterOnly ? 0 : undefined}>
            <path d={body} fill={fill} />
            <g data-part="expression" opacity="0">
              {expressions.map((expression, index) => (
                <path key={index} d={expression.d} fill={expression.fill} />
              ))}
            </g>
          </g>
        ))}
        <g ref={foregroundRef} data-face="orange" data-motion-layer="foreground" transform={transformForProgress(0)}>
          {ALOOK_LOGO_ORANGE_PATHS.map(({ d, fill }, index) => (
            <path key={index} d={d} fill={fill} />
          ))}
        </g>
      </g>
      <defs>
        <clipPath id={clipId}>
          <rect width="1024" height="1024" rx={ALOOK_LOGO_CLIP_RX} fill="white" />
        </clipPath>
      </defs>
    </svg>
  )
}
