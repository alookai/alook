"use client"

import { useSyncExternalStore } from "react"

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"

const reducedMotionListeners = new Set<() => void>()
let activeReducedMotionMql: MediaQueryList | null = null

function handleReducedMotionChange() {
  if (!activeReducedMotionMql) return
  for (const listener of [...reducedMotionListeners]) listener()
}

function subscribeReducedMotion(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {}
  }
  if (reducedMotionListeners.size === 0) {
    activeReducedMotionMql = window.matchMedia(REDUCED_MOTION_QUERY)
    activeReducedMotionMql.addEventListener("change", handleReducedMotionChange)
  }
  reducedMotionListeners.add(listener)
  return () => {
    if (!reducedMotionListeners.delete(listener)) return
    if (reducedMotionListeners.size === 0 && activeReducedMotionMql) {
      activeReducedMotionMql.removeEventListener("change", handleReducedMotionChange)
      activeReducedMotionMql = null
    }
  }
}

function getReducedMotionSnapshot(): boolean {
  if (activeReducedMotionMql) return activeReducedMotionMql.matches
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false
  }
  return window.matchMedia(REDUCED_MOTION_QUERY).matches
}

function getServerReducedMotionSnapshot(): boolean {
  return false
}

export function useReducedMotion() {
  return useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getServerReducedMotionSnapshot,
  )
}
