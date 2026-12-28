"use client"

import { THEME_SWITCHING_ATTR } from "./registry-core"

let switchGuardRaf1: number | null = null
let switchGuardRaf2: number | null = null
let activeViewTransitionToken: number | null = null
const transitionSettledListeners = new Set<() => void>()

export function isThemeViewTransitionActive(): boolean {
  return activeViewTransitionToken !== null
}

export function onThemeViewTransitionSettled(listener: () => void): () => void {
  transitionSettledListeners.add(listener)
  return () => {
    transitionSettledListeners.delete(listener)
  }
}

function notifyTransitionSettled(): void {
  for (const listener of transitionSettledListeners) {
    listener()
  }
}

function cancelPendingGuardRafs(): void {
  if (typeof window !== "undefined") {
    if (switchGuardRaf1 !== null) window.cancelAnimationFrame(switchGuardRaf1)
    if (switchGuardRaf2 !== null) window.cancelAnimationFrame(switchGuardRaf2)
  }
  switchGuardRaf1 = null
  switchGuardRaf2 = null
}

/**
 * Holds html[data-theme-switching="true"] across the full lifetime of an active
 * View Transition so document-wide CSS transitions stay suppressed until settle.
 */
export function holdThemeSwitchGuardForTransition(token: number): void {
  if (typeof document === "undefined") return
  cancelPendingGuardRafs()
  activeViewTransitionToken = token
  document.documentElement.setAttribute(THEME_SWITCHING_ATTR, "true")
}

/**
 * Releases the View Transition guard only when the releasing token is still active
 * and no concurrent double-rAF guard (e.g. style/palette switch) is pending.
 */
export function releaseThemeSwitchGuardForTransition(token: number): void {
  if (activeViewTransitionToken !== token) return
  activeViewTransitionToken = null
  if (typeof document !== "undefined" && switchGuardRaf1 === null && switchGuardRaf2 === null) {
    document.documentElement.removeAttribute(THEME_SWITCHING_ATTR)
  }
  notifyTransitionSettled()
}

/**
 * Applies a double-rAF transition suppression guard for non-View-Transition
 * switches (reduced motion, hidden tab, unsupported API, or style/palette changes).
 * Never strips the guard while an active View Transition still holds it.
 */
export function triggerThemeSwitchTransitionGuard(): void {
  if (typeof document === "undefined" || typeof window === "undefined") return
  const root = document.documentElement
  root.setAttribute(THEME_SWITCHING_ATTR, "true")
  cancelPendingGuardRafs()
  switchGuardRaf1 = window.requestAnimationFrame(() => {
    switchGuardRaf1 = null
    switchGuardRaf2 = window.requestAnimationFrame(() => {
      switchGuardRaf2 = null
      if (activeViewTransitionToken === null) {
        root.removeAttribute(THEME_SWITCHING_ATTR)
      }
    })
  })
}

export function resetThemeSwitchGuardForTest(): void {
  cancelPendingGuardRafs()
  activeViewTransitionToken = null
  transitionSettledListeners.clear()
  if (typeof document !== "undefined") {
    document.documentElement.removeAttribute(THEME_SWITCHING_ATTR)
  }
}
