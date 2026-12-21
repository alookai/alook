"use client"

import { LazyMotion, domMin, m, useAnimation, type MotionStyle, type Variants } from "motion/react"
import { useLucideContext, type LucideProps } from "lucide-react"
import { Fragment, forwardRef, useEffect, useImperativeHandle, useRef, type ReactNode } from "react"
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

type MotionEase = "easeInOut" | "easeOut" | "easeIn" | "linear"
type MotionOrigin = readonly [number, number] | "top center"

const VIEW_BOX_CENTER: MotionStyle = { transformBox: "view-box", transformOrigin: "12px 12px" }
const MOTION_NORMALS = { x: 0, y: 0, translateY: 0, rotate: 0, scale: 1, scaleX: 1, scaleY: 1, opacity: 1 } as const
type MotionKey = keyof typeof MOTION_NORMALS

type MotionSpec = Partial<Record<MotionKey, number[]>> & {
  duration?: number
  times?: number[]
  ease?: MotionEase
  delay?: number
  instantReset?: boolean
  normalX?: number
}

type LayeredNode =
  | { key?: string; static: ReactNode }
  | { key?: string; motion: MotionSpec; origin?: MotionOrigin; artwork?: ReactNode; children?: readonly LayeredNode[] }

type SingleMotionConfig = MotionSpec & {
  origin?: MotionOrigin
  paths?: readonly string[]
  artwork?: ReactNode
  items?: readonly { artwork: ReactNode; origin?: MotionOrigin; delay?: number }[]
  staticBefore?: ReactNode
  staticAfter?: ReactNode
}

function originStyle(origin?: MotionOrigin): MotionStyle | undefined {
  if (!origin) return undefined
  if (origin === "top center") return { transformBox: "view-box", transformOrigin: "top center" }
  return { transformBox: "view-box", originX: `${origin[0]}px`, originY: `${origin[1]}px` }
}

function buildMotionVariants(spec: MotionSpec, duration: number): Variants {
  const normal: Record<string, unknown> = {}
  const animate: Record<string, unknown> = {}
  for (const key of Object.keys(MOTION_NORMALS) as MotionKey[]) {
    const frames = spec[key]
    if (!frames) continue
    normal[key] = key === "x" ? (spec.normalX ?? 0) : MOTION_NORMALS[key]
    animate[key] = frames
  }
  if (spec.instantReset) normal.transition = { duration: 0 }
  animate.transition = {
    duration: (spec.duration ?? 0.6) * duration,
    ease: spec.ease ?? "easeInOut",
    ...(spec.times ? { times: spec.times } : {}),
    ...(spec.delay ? { delay: spec.delay * duration } : {}),
  }
  return { normal, animate } as Variants
}

const renderPaths = (paths?: readonly string[]) => paths?.map((d) => <path key={d} d={d} />)

function renderLayeredNodes(nodes: readonly LayeredNode[], duration: number): ReactNode {
  return nodes.map((node, index) => {
    const key = node.key ?? index
    if ("static" in node) return <Fragment key={key}>{node.static}</Fragment>
    return (
      <m.g key={key} variants={buildMotionVariants(node.motion, duration)} style={originStyle(node.origin)}>
        {node.artwork}
        {node.children ? renderLayeredNodes(node.children, duration) : null}
      </m.g>
    )
  })
}

export function createLayeredAnimatedIcon(names: string[], nodes: readonly LayeredNode[]) {
  return createAnimatedIcon(names, function useArtwork(controls, duration) {
    return (
      <m.g animate={controls} initial="normal" style={VIEW_BOX_CENTER}>
        {renderLayeredNodes(nodes, duration)}
      </m.g>
    )
  })
}

function createSingleMotionIcon(names: string[], config: SingleMotionConfig, defaultOrigin?: MotionOrigin) {
  const { origin = defaultOrigin, paths, artwork, items, staticBefore, staticAfter, ...motion } = config
  const animatedNodes: LayeredNode[] = items
    ? items.map((item) => ({
        motion: { ...motion, ...(item.delay !== undefined ? { delay: item.delay } : {}) },
        origin: item.origin ?? origin,
        artwork: item.artwork,
      }))
    : [{ motion, origin, artwork: artwork ?? renderPaths(paths) }]
  return createLayeredAnimatedIcon(names, [
    ...(staticBefore ? [{ static: staticBefore }] : []),
    ...animatedNodes,
    ...(staticAfter ? [{ static: staticAfter }] : []),
  ])
}

export function createNudgeAnimatedIcon(names: string[], config: SingleMotionConfig & { animateOnPath?: boolean }) {
  if (!config.animateOnPath) return createSingleMotionIcon(names, config)
  const { paths, ...motion } = config
  return createAnimatedIcon(names, function useArtwork(controls, duration) {
    const variants = buildMotionVariants(motion, duration)
    return (
      <m.g animate={controls} initial="normal" style={VIEW_BOX_CENTER}>
        {paths?.map((d) => <m.path key={d} d={d} variants={variants} />)}
      </m.g>
    )
  })
}

export function createRotateAnimatedIcon(names: string[], config: SingleMotionConfig & { rotate: number[] }) {
  return createSingleMotionIcon(names, config, [12, 12])
}

export function createScaleAnimatedIcon(names: string[], config: SingleMotionConfig) {
  return createSingleMotionIcon(names, config, [12, 12])
}

const isPathList = (value: readonly string[] | ReactNode): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string")

export function createSlashOffAnimatedIcon(
  names: string[],
  body: readonly string[] | ReactNode,
  slashPath = "m2 2 20 20",
  options: { bodyOpacity?: number; dashOffset?: number; dashArray?: string; slashLine?: readonly [number, number, number, number] } = {},
) {
  const { bodyOpacity = 0.45, dashOffset = 31, dashArray = "30 200", slashLine } = options
  const bodyMotion: MotionSpec = { opacity: [1, bodyOpacity, 1], duration: 0.7 }
  return createAnimatedIcon(names, function useArtwork(controls, duration) {
    const slashVariants: Variants = {
      normal: { strokeDashoffset: 0 },
      animate: { strokeDashoffset: [dashOffset, 0], transition: { duration: 0.45 * duration, ease: "easeInOut", delay: 0.1 * duration } },
    }
    return (
      <m.g animate={controls} initial="normal" style={VIEW_BOX_CENTER}>
        <m.g variants={buildMotionVariants(bodyMotion, duration)}>
          {isPathList(body) ? renderPaths(body) : body}
        </m.g>
        {slashLine ? (
          <m.line x1={slashLine[0]} x2={slashLine[1]} y1={slashLine[2]} y2={slashLine[3]} strokeDasharray={dashArray} strokeDashoffset="0" variants={slashVariants} />
        ) : (
          <m.path d={slashPath} strokeDasharray={dashArray} strokeDashoffset="0" variants={slashVariants} />
        )}
      </m.g>
    )
  })
}
