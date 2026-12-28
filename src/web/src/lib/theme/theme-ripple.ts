"use client"

import { flushSync } from "react-dom"
import {
  cancelAnalyticsTimer,
  failAnalyticsTimer,
  finishAnalyticsTimer,
  startAnalyticsTimer,
} from "@/lib/analytics-foundation"
import {
  THEME_MODE_ATTR,
  syncThemeColorToVisibleBackground,
  type ThemeMode,
} from "./registry-core"
import {
  holdThemeSwitchGuardForTransition,
  releaseThemeSwitchGuardForTransition,
  resetThemeSwitchGuardForTest,
  triggerThemeSwitchTransitionGuard,
} from "./theme-switch-guard"

export const THEME_SYSTEM_MEDIA_QUERY = "(prefers-color-scheme: dark)"

interface ThemeRippleClickEvent {
  readonly clientX: number
  readonly clientY: number
  readonly currentTarget?: { getBoundingClientRect(): DOMRect } | null
}

interface ThemeRipplePoint {
  readonly x: number
  readonly y: number
}

export type ThemeRippleOrigin = ThemeRippleClickEvent | ThemeRipplePoint | DOMRect

const FALLBACK_RIPPLE_ORIGIN: ThemeRipplePoint = { x: 24, y: 24 }
const RIPPLE_ORIGIN_SELECTORS = [
  '[data-slot="server-rail-home"]',
  '[data-slot="brand-logo"]',
] as const

let activeThemeViewTransition: ViewTransition | null = null
let activeThemeViewTransitionSeq = 0

export function resetThemeRippleStateForTest(): void {
  activeThemeViewTransition = null
  activeThemeViewTransitionSeq = 0
  resetThemeSwitchGuardForTest()
}

export function readCurrentRootThemeMode(): ThemeMode {
  if (typeof document === "undefined") return "light"
  const root = document.documentElement
  return root.classList.contains("dark")
    || root.getAttribute(THEME_MODE_ATTR) === "dark"
    || root.getAttribute("data-tn-mode") === "dark"
    ? "dark"
    : "light"
}

export function resolveEffectiveThemeMode(
  theme: string | undefined,
  systemDark?: boolean,
): ThemeMode {
  if (theme === "dark" || theme === "light") return theme
  const dark =
    systemDark
    ?? (typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia(THEME_SYSTEM_MEDIA_QUERY).matches)
  return dark ? "dark" : "light"
}

export function syncRootThemeMode(
  mode: ThemeMode,
  options?: { viewTransitionSeq?: number },
): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  const opposite: ThemeMode = mode === "dark" ? "light" : "dark"
  if (root.classList.contains(opposite)) root.classList.remove(opposite)
  if (!root.classList.contains(mode)) root.classList.add(mode)
  if (root.getAttribute(THEME_MODE_ATTR) !== mode) root.setAttribute(THEME_MODE_ATTR, mode)
  if (root.getAttribute("data-tn-mode") !== mode) root.setAttribute("data-tn-mode", mode)
  if (root.style.colorScheme !== mode) root.style.colorScheme = mode
  // Clear stale inline backgroundColor and edge-fade paint so CSS variables
  // paint the new mode immediately inside the new snapshot.
  if (root.style.backgroundColor) root.style.backgroundColor = ""
  if (document.body?.style.getPropertyValue("--app-edge-fade-color")) {
    document.body.style.removeProperty("--app-edge-fade-color")
  }
  if (options?.viewTransitionSeq !== undefined) {
    holdThemeSwitchGuardForTransition(options.viewTransitionSeq)
  } else {
    triggerThemeSwitchTransitionGuard()
  }
}

function cancelActiveThemeViewTransition(): void {
  if (activeThemeViewTransition === null) return
  const prev = activeThemeViewTransition
  const prevSeq = activeThemeViewTransitionSeq
  activeThemeViewTransition = null
  activeThemeViewTransitionSeq += 1
  try {
    prev.skipTransition()
  } catch {}
  releaseThemeSwitchGuardForTransition(prevSeq)
}

function syncEdgeFadeSynchronously(): void {
  if (typeof document === "undefined" || !document.body) return
  flushSync(() => {
    syncThemeColorToVisibleBackground()
  })
}

export function resolveThemeRippleOrigin(origin?: ThemeRippleOrigin): ThemeRipplePoint {
  if (origin && "width" in origin) {
    if (origin.width > 0 || origin.height > 0) {
      return { x: origin.left + origin.width / 2, y: origin.top + origin.height / 2 }
    }
  } else if (origin && "x" in origin) {
    return { x: origin.x, y: origin.y }
  } else if (origin && "clientX" in origin) {
    if (origin.clientX !== 0 || origin.clientY !== 0) {
      return { x: origin.clientX, y: origin.clientY }
    }
    const rect = origin.currentTarget?.getBoundingClientRect()
    if (rect && (rect.width > 0 || rect.height > 0)) {
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }
  }
  if (typeof document !== "undefined" && typeof window !== "undefined") {
    for (const selector of RIPPLE_ORIGIN_SELECTORS) {
      for (const el of document.querySelectorAll<HTMLElement>(selector)) {
        if (el.closest('[inert], [aria-hidden="true"]')) continue
        const style = window.getComputedStyle(el)
        if (
          style.display === "none"
          || style.visibility === "hidden"
          || Number.parseFloat(style.opacity || "1") <= 0
        ) continue
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) continue
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        if (x >= 0 && x <= window.innerWidth && y >= 0 && y <= window.innerHeight) {
          return { x, y }
        }
      }
    }
  }
  return FALLBACK_RIPPLE_ORIGIN
}

export function runThemeRippleTransition({
  nextMode,
  currentMode,
  apply,
  origin,
}: {
  nextMode: ThemeMode
  currentMode?: ThemeMode
  apply: () => void
  origin?: ThemeRippleOrigin
}): void {
  if (nextMode === (currentMode ?? readCurrentRootThemeMode())) {
    cancelActiveThemeViewTransition()
    apply()
    return
  }

  const telemetryToken = startAnalyticsTimer("theme.switch", "theme.switch", {
    surface: "appearance",
    target: nextMode,
  })

  const reduced =
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches

  if (
    typeof document === "undefined"
    || typeof window === "undefined"
    || typeof document.startViewTransition !== "function"
    || document.visibilityState !== "visible"
    || reduced
  ) {
    cancelActiveThemeViewTransition()
    syncRootThemeMode(nextMode)
    flushSync(apply)
    syncEdgeFadeSynchronously()
    if (telemetryToken) finishAnalyticsTimer("theme.switch")
    return
  }

  const { x, y } = resolveThemeRippleOrigin(origin)
  const viewportWidth = Math.max(window.innerWidth, document.documentElement.clientWidth)
  const viewportHeight = Math.max(window.innerHeight, document.documentElement.clientHeight)
  const maxR = Math.ceil(
    Math.hypot(
      Math.max(x, viewportWidth - x),
      Math.max(y, viewportHeight - y),
    ),
  ) + 1

  const prev = activeThemeViewTransition
  activeThemeViewTransition = null
  const seq = ++activeThemeViewTransitionSeq
  if (prev !== null) {
    try {
      prev.skipTransition()
    } catch {}
    holdThemeSwitchGuardForTransition(seq)
  }

  let transition: ViewTransition
  try {
    transition = document.startViewTransition(() => {
      if (activeThemeViewTransitionSeq !== seq) return
      syncRootThemeMode(nextMode, { viewTransitionSeq: seq })
      flushSync(apply)
      syncEdgeFadeSynchronously()
    })
  } catch (error) {
    if (telemetryToken) failAnalyticsTimer("theme.switch", error, telemetryToken)
    releaseThemeSwitchGuardForTransition(seq)
    throw error
  }
  if (activeThemeViewTransitionSeq === seq) {
    activeThemeViewTransition = transition
  }

  transition.ready
    .then(() => {
      if (activeThemeViewTransitionSeq !== seq) return
      document.documentElement.animate?.(
        {
          clipPath: [
            `circle(0px at ${x}px ${y}px)`,
            `circle(${maxR}px at ${x}px ${y}px)`,
          ],
        },
        {
          duration: 450,
          easing: "ease-in",
          fill: "both",
          pseudoElement: "::view-transition-new(root)",
        },
      )
    })
    .catch(() => {})

  transition.finished
    .catch(() => {})
    .finally(() => {
      if (activeThemeViewTransitionSeq === seq) {
        activeThemeViewTransition = null
        releaseThemeSwitchGuardForTransition(seq)
        if (telemetryToken) finishAnalyticsTimer("theme.switch")
      } else if (telemetryToken) {
        cancelAnalyticsTimer("theme.switch", telemetryToken)
      }
    })
}

export default function runThemeRipple(
  dark: boolean,
  apply: () => void,
  origin?: ThemeRippleOrigin,
): void {
  runThemeRippleTransition({ nextMode: dark ? "dark" : "light", apply, origin })
}
