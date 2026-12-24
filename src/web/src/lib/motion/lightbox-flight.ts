export const FLIGHT_EASE = "cubic-bezier(0.32, 0.72, 0, 1)"
const REDUCED_FADE_MS = 150

export type FlightRect = {
  readonly top: number
  readonly left: number
  readonly width: number
  readonly height: number
}

const activeFlights = new WeakMap<Element, Animation>()
const hiddenSources = new Map<string, HTMLElement>()

export function isReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

function isMobileViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(max-width: 639px)").matches
}

export function captureFlightRect(element: Element | null | undefined): FlightRect | null {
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

function isRectOnScreen(rect: FlightRect): boolean {
  if (typeof window === "undefined") return true
  const vw = window.innerWidth || 0
  const vh = window.innerHeight || 0
  if (vw <= 0 || vh <= 0) return true
  return (
    rect.left + rect.width > 0
    && rect.left < vw
    && rect.top + rect.height > 0
    && rect.top < vh
  )
}

function findSourceElement(sourceKey: string | undefined): HTMLElement | null {
  if (!sourceKey || typeof document === "undefined") return null
  const candidates = document.querySelectorAll<HTMLElement>("[data-lightbox-source]")
  for (const el of candidates) {
    if (el.dataset.lightboxSource === sourceKey) return el
  }
  return null
}

export function findLightboxSourceRect(sourceKey: string | undefined): FlightRect | null {
  const el = findSourceElement(sourceKey)
  if (!el) return null
  const img = el.querySelector("img")
  const rect = captureFlightRect(img ?? el)
  if (!rect || !isRectOnScreen(rect)) return null
  return rect
}

export function hideLightboxSource(sourceKey: string | undefined): void {
  if (!sourceKey) return
  const el = findSourceElement(sourceKey)
  if (!el) return
  const prev = hiddenSources.get(sourceKey)
  if (prev && prev !== el) {
    prev.style.opacity = ""
  }
  el.style.opacity = "0"
  hiddenSources.set(sourceKey, el)
}

export function restoreLightboxSource(sourceKey: string | undefined): void {
  if (!sourceKey) return
  const stored = hiddenSources.get(sourceKey)
  if (stored) {
    stored.style.opacity = ""
    hiddenSources.delete(sourceKey)
  }
  const live = findSourceElement(sourceKey)
  if (live && live !== stored) {
    live.style.opacity = ""
  }
}

export function computeFlightTransform(source: FlightRect, target: FlightRect): string | null {
  if (source.width <= 0 || source.height <= 0 || target.width <= 0 || target.height <= 0) {
    return null
  }
  const sourceCx = source.left + source.width / 2
  const sourceCy = source.top + source.height / 2
  const targetCx = target.left + target.width / 2
  const targetCy = target.top + target.height / 2
  const dx = sourceCx - targetCx
  const dy = sourceCy - targetCy
  const sx = Math.max(0.05, Math.min(4, source.width / target.width))
  const sy = Math.max(0.05, Math.min(4, source.height / target.height))
  if (
    Math.abs(dx) < 0.5
    && Math.abs(dy) < 0.5
    && Math.abs(sx - 1) < 0.01
    && Math.abs(sy - 1) < 0.01
  ) {
    return null
  }
  return `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`
}

function trackFlight(element: Element, animation: Animation): Animation {
  activeFlights.get(element)?.cancel()
  activeFlights.set(element, animation)
  const cleanup = () => {
    if (activeFlights.get(element) === animation) {
      activeFlights.delete(element)
    }
  }
  animation.addEventListener?.("finish", cleanup, { once: true })
  animation.addEventListener?.("cancel", cleanup, { once: true })
  return animation
}

const FALLBACK_CORNER_RADIUS_PX = 10

function animateStageCornerRadius(
  stage: HTMLElement,
  sourceRect: FlightRect,
  targetRect: FlightRect,
  direction: "open" | "close",
  duration: number,
) {
  const scale = Math.max(
    0.12,
    Math.min(1, sourceRect.width / targetRect.width, sourceRect.height / targetRect.height),
  )
  const imgs = stage.querySelectorAll("img")
  for (const img of imgs) {
    if (typeof img.animate !== "function") continue
    const computedRadius = typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? Number.parseFloat(window.getComputedStyle(img).borderRadius)
      : Number.NaN
    const targetRadius = Number.isFinite(computedRadius) && computedRadius > 0
      ? computedRadius
      : FALLBACK_CORNER_RADIUS_PX
    const compensatedRadius = `${(targetRadius / scale).toFixed(1)}px`
    const settledRadius = `${targetRadius.toFixed(1)}px`
    const frames = direction === "open"
      ? [{ borderRadius: compensatedRadius }, { borderRadius: settledRadius }]
      : [{ borderRadius: settledRadius }, { borderRadius: compensatedRadius }]
    trackFlight(
      img,
      img.animate(frames, {
        duration,
        easing: FLIGHT_EASE,
        ...(direction === "close" ? { fill: "forwards" as const } : {}),
      }),
    )
  }
}

export function animateLightboxOpen(
  stage: HTMLElement | null | undefined,
  sourceRect: FlightRect | null | undefined,
  targetRect: FlightRect | null | undefined,
): Animation | null {
  if (!stage || typeof stage.animate !== "function") return null
  if (isReducedMotion()) {
    return trackFlight(
      stage,
      stage.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: REDUCED_FADE_MS,
        easing: "ease-out",
      }),
    )
  }
  if (!sourceRect || !targetRect) return null
  const fromTransform = computeFlightTransform(sourceRect, targetRect)
  if (!fromTransform) return null
  const duration = isMobileViewport() ? 400 : 320
  animateStageCornerRadius(stage, sourceRect, targetRect, "open", duration)
  return trackFlight(
    stage,
    stage.animate(
      [
        { transform: fromTransform },
        { transform: "translate3d(0, 0, 0) scale(1, 1)" },
      ],
      { duration, easing: FLIGHT_EASE },
    ),
  )
}

export function animateLightboxClose(
  stage: HTMLElement | null | undefined,
  sourceRect: FlightRect | null | undefined,
  currentRect: FlightRect | null | undefined,
): Animation | null {
  if (!stage || typeof stage.animate !== "function") return null
  if (isReducedMotion()) {
    return trackFlight(
      stage,
      stage.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: REDUCED_FADE_MS,
        easing: "ease-out",
        fill: "forwards",
      }),
    )
  }
  if (sourceRect && currentRect) {
    const toTransform = computeFlightTransform(sourceRect, currentRect)
    if (toTransform) {
      const duration = isMobileViewport() ? 320 : 260
      animateStageCornerRadius(stage, sourceRect, currentRect, "close", duration)
      return trackFlight(
        stage,
        stage.animate(
          [
            { transform: "translate3d(0, 0, 0) scale(1, 1)" },
            { transform: toTransform },
          ],
          { duration, easing: FLIGHT_EASE, fill: "forwards" },
        ),
      )
    }
  }
  return trackFlight(
    stage,
    stage.animate(
      [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: "scale(0.92)" },
      ],
      { duration: 180, easing: "ease-out", fill: "forwards" },
    ),
  )
}

export function animateLightboxSlide(
  stage: HTMLElement | null | undefined,
  direction: 1 | -1,
): Animation | null {
  if (!stage || typeof stage.animate !== "function") return null
  if (isReducedMotion()) {
    return trackFlight(
      stage,
      stage.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: REDUCED_FADE_MS,
        easing: "ease-out",
      }),
    )
  }
  const offsetPx = direction * 28
  return trackFlight(
    stage,
    stage.animate(
      [
        { opacity: 0, transform: `translate3d(${offsetPx}px, 0, 0)` },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      { duration: 220, easing: FLIGHT_EASE },
    ),
  )
}
