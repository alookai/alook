"use client"

import { LazyMotion, domMin, m, useAnimation, type Variants } from "motion/react"
import { useLucideContext, type LucideProps } from "lucide-react"
import { forwardRef, useEffect, useImperativeHandle, useRef, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { useReducedMotion } from "@/hooks/use-reduced-motion"

type CompatibleIconProps = Omit<LucideProps, "absoluteStrokeWidth"> & { absoluteStrokeWidth?: boolean }
type AnimatedIconProps = CompatibleIconProps & { duration?: number; isAnimated?: boolean }
type Artwork = (controls: ReturnType<typeof useAnimation>, duration: number) => ReactNode

function isPointerEventsNone(el: Element): boolean {
  if ((el instanceof HTMLElement || el instanceof SVGElement) && el.style.pointerEvents === "none") {
    return true
  }
  if (el.classList.contains("pointer-events-none")) return true
  const parent = el.parentElement
  if (
    el instanceof SVGElement
    && parent
    && (parent.classList.contains("[&>svg]:pointer-events-none") || parent.classList.contains("[&_svg]:pointer-events-none"))
  ) {
    return true
  }
  return false
}

export function createAnimatedIcon(names: string[], useArtwork: Artwork) {
  const AnimatedIcon = forwardRef<SVGSVGElement, AnimatedIconProps>(function AnimatedIcon(
    { size: ownSize, color: ownColor, strokeWidth: ownStrokeWidth, absoluteStrokeWidth: ownAbsoluteStrokeWidth, nonScalingStroke: ownNonScalingStroke, className, width: ownWidth, height: ownHeight, children, duration = 1, isAnimated = true, ...props },
    ref,
  ) {
    const context: CompatibleIconProps | undefined = useLucideContext()
    const size = ownSize ?? context?.size ?? 24
    const width = ownWidth ?? size
    const height = ownHeight ?? size
    const color = ownColor ?? context?.color ?? "currentColor"
    const strokeWidth = ownStrokeWidth ?? context?.strokeWidth ?? 2
    const absoluteStrokeWidth = ownAbsoluteStrokeWidth ?? context?.absoluteStrokeWidth ?? false
    const nonScalingStroke = ownNonScalingStroke ?? context?.nonScalingStroke ?? false
    const controls = useAnimation()
    const reduced = useReducedMotion()
    const svg = useRef<SVGSVGElement>(null)
    useImperativeHandle(ref, () => svg.current!, [])

    useEffect(() => {
      const element = svg.current
      if (!element) return
      const control = element.closest("button,a[href],[role='button'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option']")
      let target: Element = control ?? element
      while (!control && isPointerEventsNone(target) && target.parentElement) target = target.parentElement
      const enter = () => {
        if (!isAnimated || reduced || element.closest(":disabled,[aria-disabled='true'],[data-disabled]:not([data-disabled='false']),[inert]")) return
        void controls.start("animate")
      }
      const leave = () => { void controls.start("normal") }
      target.addEventListener("mouseenter", enter)
      target.addEventListener("mouseleave", leave)
      return () => {
        target.removeEventListener("mouseenter", enter)
        target.removeEventListener("mouseleave", leave)
      }
    }, [controls, isAnimated, reduced, className])

    const accessible = Boolean(children) || Object.keys(props).some((key) => key.startsWith("aria-") || key === "role" || key === "title")
    return (
      <LazyMotion features={domMin} strict>
        <svg
          ref={svg}
          xmlns="http://www.w3.org/2000/svg"
          width={width}
          height={height}
          viewBox="0 0 24 24"
          fill="none"
          stroke={color}
          strokeWidth={absoluteStrokeWidth ? Number(strokeWidth) * 24 / Number(width) : strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden={accessible ? undefined : true}
          className={cn("lucide", names.map((name) => `lucide-${name}`), context?.className, nonScalingStroke && "**:[vector-effect:non-scaling-stroke]", className)}
          {...props}
        >
          {useArtwork(controls, duration)}
          {children}
        </svg>
      </LazyMotion>
    )
  })
  AnimatedIcon.displayName = `${names[0]}Icon`
  return AnimatedIcon
}

export function createNudgeAnimatedIcon(
  names: string[],
  config: {
    x?: number[]
    y?: number[]
    times: number[]
    paths: readonly string[]
    animateOnPath?: boolean
  },
) {
  return createAnimatedIcon(names, function useArtwork(controls, duration) {
    const nudgeVariants: Variants = {
      normal: { ...(config.x ? { x: 0 } : {}), ...(config.y ? { y: 0 } : {}) },
      animate: {
        ...(config.x ? { x: config.x } : {}),
        ...(config.y ? { y: config.y } : {}),
        transition: { duration: 0.6 * duration, times: config.times, ease: "easeInOut" },
      },
    }
    const gStyle = { transformBox: "view-box" as const, transformOrigin: "12px 12px" }
    if (config.animateOnPath) {
      return (
        <m.g animate={controls} initial="normal" style={gStyle}>
          {config.paths.map((d) => <m.path key={d} d={d} variants={nudgeVariants} />)}
        </m.g>
      )
    }
    return (
      <m.g animate={controls} initial="normal" variants={nudgeVariants} style={gStyle}>
        {config.paths.map((d) => <path key={d} d={d} />)}
      </m.g>
    )
  })
}

export function createSlashOffAnimatedIcon(
  names: string[],
  bodyPaths: readonly string[],
  slashPath = "m2 2 20 20",
) {
  return createAnimatedIcon(names, function useArtwork(controls, duration) {
    const bodyVariants: Variants = {
      normal: { opacity: 1 },
      animate: {
        opacity: [1, 0.45, 1],
        transition: { duration: 0.7 * duration, ease: "easeInOut" },
      },
    }
    const slashVariants: Variants = {
      normal: { strokeDashoffset: 0 },
      animate: {
        strokeDashoffset: [31, 0],
        transition: { duration: 0.45 * duration, ease: "easeInOut", delay: 0.1 * duration },
      },
    }
    return (
      <m.g animate={controls} initial="normal" style={{ transformBox: "view-box", transformOrigin: "12px 12px" }}>
        <m.g variants={bodyVariants}>
          {bodyPaths.map((d) => <path key={d} d={d} />)}
        </m.g>
        <m.path d={slashPath} strokeDasharray="30 200" strokeDashoffset="0" variants={slashVariants} />
      </m.g>
    )
  })
}
