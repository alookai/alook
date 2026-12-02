export const CONTINUITY_EASE = "cubic-bezier(0.32, 0.72, 0, 1)"
const REFLOW_EASE = "cubic-bezier(0.65, 0, 0.35, 1)"
export const REDUCED_FADE_MS = 150

export type MotionRect = {
  readonly top: number
  readonly left: number
  readonly width: number
  readonly height: number
}

const activeAnimations = new WeakMap<Element, Animation>()

function isReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

function isMobileMotionViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(max-width: 639px)").matches
}

export function continuityDuration(
  phoneMs: number,
  desktopMs = Math.round((phoneMs * 2) / 3),
  keyboard = false,
): number {
  if (isReducedMotion()) return REDUCED_FADE_MS
  const base = isMobileMotionViewport() ? phoneMs : desktopMs
  return keyboard ? Math.round(base * 0.78) : base
}

export function captureRect(element: Element | null | undefined): MotionRect | null {
  if (!element || typeof element.getBoundingClientRect !== "function") return null
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  return {
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  }
}

function trackAnimation(element: Element, animation: Animation): Animation {
  activeAnimations.get(element)?.cancel()
  activeAnimations.set(element, animation)
  const cleanup = () => {
    if (activeAnimations.get(element) === animation) {
      activeAnimations.delete(element)
    }
  }
  animation.addEventListener?.("finish", cleanup, { once: true })
  animation.addEventListener?.("cancel", cleanup, { once: true })
  return animation
}

export type FlipOptions = {
  phoneMs?: number
  desktopMs?: number
  keyboard?: boolean
  easing?: string
  fadeIn?: boolean
}

export function animateFlipFromRect(
  element: HTMLElement | null | undefined,
  fromRect: MotionRect | null | undefined,
  options: FlipOptions = {},
): Animation | null {
  if (!element || !fromRect || typeof element.animate !== "function") return null
  const toRect = captureRect(element)
  if (!toRect) return null
  return animateFlipBetweenRects(element, fromRect, toRect, options)
}

export function animateFlipBetweenRects(
  element: HTMLElement | null | undefined,
  fromRect: MotionRect | null | undefined,
  toRect: MotionRect | null | undefined,
  options: FlipOptions = {},
): Animation | null {
  if (!element || !fromRect || !toRect || typeof element.animate !== "function") return null

  const {
    phoneMs = 450,
    desktopMs,
    keyboard = false,
    easing = CONTINUITY_EASE,
    fadeIn = false,
  } = options

  const duration = continuityDuration(phoneMs, desktopMs, keyboard)

  if (isReducedMotion()) {
    return trackAnimation(
      element,
      element.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: REDUCED_FADE_MS,
        easing: "ease-out",
      }),
    )
  }

  const fromCenterX = fromRect.left + fromRect.width / 2
  const fromCenterY = fromRect.top + fromRect.height / 2
  const toCenterX = toRect.left + toRect.width / 2
  const toCenterY = toRect.top + toRect.height / 2
  const dx = fromCenterX - toCenterX
  const dy = fromCenterY - toCenterY
  const sx = Math.max(0.15, Math.min(4, fromRect.width / toRect.width))
  const sy = Math.max(0.15, Math.min(4, fromRect.height / toRect.height))

  if (
    Math.abs(dx) < 0.5 &&
    Math.abs(dy) < 0.5 &&
    Math.abs(sx - 1) < 0.01 &&
    Math.abs(sy - 1) < 0.01
  ) {
    return null
  }

  const fromFrame: Keyframe = {
    transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`,
    ...(fadeIn ? { opacity: 0.4 } : {}),
  }
  const toFrame: Keyframe = {
    transform: "translate3d(0, 0, 0) scale(1, 1)",
    ...(fadeIn ? { opacity: 1 } : {}),
  }

  return trackAnimation(
    element,
    element.animate([fromFrame, toFrame], {
      duration,
      easing,
    }),
  )
}

export function animateSlideFade(
  element: HTMLElement | null | undefined,
  offset: { x?: number; y?: number },
  options: FlipOptions = {},
): Animation | null {
  if (!element || typeof element.animate !== "function") return null
  const {
    phoneMs = 350,
    desktopMs,
    keyboard = false,
    easing = CONTINUITY_EASE,
  } = options
  const duration = continuityDuration(phoneMs, desktopMs, keyboard)

  if (isReducedMotion()) {
    return trackAnimation(
      element,
      element.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: REDUCED_FADE_MS,
        easing: "ease-out",
      }),
    )
  }

  const x = offset.x ?? 0
  const y = offset.y ?? 0
  return trackAnimation(
    element,
    element.animate(
      [
        { opacity: 0, transform: `translate3d(${x}px, ${y}px, 0)` },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      { duration, easing },
    ),
  )
}

export function animateListReflow(
  elements: Iterable<HTMLElement>,
  previousRects: ReadonlyMap<Element, MotionRect>,
  options: { phoneMs?: number; desktopMs?: number; easing?: string } = {},
): Animation[] {
  if (isReducedMotion()) return []
  const duration = continuityDuration(options.phoneMs ?? 320, options.desktopMs ?? 220)
  const easing = options.easing ?? REFLOW_EASE
  const animations: Animation[] = []

  for (const element of elements) {
    if (typeof element.animate !== "function") continue
    const prev = previousRects.get(element)
    if (!prev) continue
    const next = captureRect(element)
    if (!next) continue
    const dx = prev.left - next.left
    const dy = prev.top - next.top
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
    animations.push(
      trackAnimation(
        element,
        element.animate(
          [
            { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ],
          { duration, easing },
        ),
      ),
    )
  }
  return animations
}
