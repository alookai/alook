"use client"

import { flushSync } from "react-dom"
import {
  THEME_MODE_ATTR,
  THEME_SWITCHING_ATTR,
  type ThemeMode,
} from "./registry-core"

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

let switchGuardRaf1: number | null = null
let switchGuardRaf2: number | null = null
let activeThemeViewTransition: ViewTransition | null = null
let activeThemeViewTransitionSeq = 0

function triggerRootThemeSwitchGuard(): void {
  if (typeof document === "undefined" || typeof window === "undefined") return
  const root = document.documentElement
  root.setAttribute(THEME_SWITCHING_ATTR, "true")
  if (switchGuardRaf1 !== null) window.cancelAnimationFrame(switchGuardRaf1)
  if (switchGuardRaf2 !== null) window.cancelAnimationFrame(switchGuardRaf2)
  switchGuardRaf1 = window.requestAnimationFrame(() => {
    switchGuardRaf1 = null
    switchGuardRaf2 = window.requestAnimationFrame(() => {
      switchGuardRaf2 = null
      root.removeAttribute(THEME_SWITCHING_ATTR)
    })
  })
}

export function resetThemeRippleStateForTest(): void {
  if (typeof window !== "undefined") {
    if (switchGuardRaf1 !== null) window.cancelAnimationFrame(switchGuardRaf1)
    if (switchGuardRaf2 !== null) window.cancelAnimationFrame(switchGuardRaf2)
  }
  switchGuardRaf1 = null
  switchGuardRaf2 = null
  activeThemeViewTransition = null
  activeThemeViewTransitionSeq = 0
  if (typeof document !== "undefined") {
    document.documentElement.removeAttribute(THEME_SWITCHING_ATTR)
  }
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

export function syncRootThemeMode(mode: ThemeMode): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  root.classList.remove("light", "dark")
  root.classList.add(mode)
  root.setAttribute(THEME_MODE_ATTR, mode)
  root.setAttribute("data-tn-mode", mode)
  root.style.colorScheme = mode
  // Clear stale inline backgroundColor stamped by bootstrap/ThemeColorSync so CSS
  // root variables paint the new mode immediately inside the new snapshot.
  root.style.backgroundColor = ""
  triggerRootThemeSwitchGuard()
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
    apply()
    return
  }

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
    syncRootThemeMode(nextMode)
    apply()
    return
  }

  const { x, y } = resolveThemeRippleOrigin(origin)
  const maxR = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  )

  try {
    activeThemeViewTransition?.skipTransition()
  } catch {}

  const seq = ++activeThemeViewTransitionSeq
  const transition = document.startViewTransition(() => {
    syncRootThemeMode(nextMode)
    flushSync(apply)
  })
  activeThemeViewTransition = transition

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
          duration: 420,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          pseudoElement: "::view-transition-new(root)",
        },
      )
    })
    .catch(() => {})

  transition.finished
    .catch(() => {})
    .finally(() => {
      if (activeThemeViewTransitionSeq === seq) activeThemeViewTransition = null
    })
}

export default function runThemeRipple(
  dark: boolean,
  apply: () => void,
  origin?: ThemeRippleOrigin,
): void {
  runThemeRippleTransition({ nextMode: dark ? "dark" : "light", apply, origin })
}
