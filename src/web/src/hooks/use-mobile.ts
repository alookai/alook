"use client"

import { useSyncExternalStore } from "react"

// Aligned to Tailwind's `sm` breakpoint. See DESIGN.md → Breakpoints.
const MOBILE_BREAKPOINT = 640
const MOBILE_MEDIA_QUERY = `(max-width: ${MOBILE_BREAKPOINT - 1}px)`

export type Breakpoint = "unknown" | "desktop" | "mobile"

// Pure mapping from matchMedia results to a Breakpoint — exported for testing.
export function resolveBreakpoint(matches: { mobile: boolean }): Breakpoint {
  return matches.mobile ? "mobile" : "desktop"
}

const breakpointListeners = new Set<() => void>()
let activeBreakpointMql: MediaQueryList | null = null

function handleBreakpointChange() {
  if (!activeBreakpointMql) return
  for (const listener of [...breakpointListeners]) listener()
}

function subscribeBreakpoint(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {}
  }
  if (breakpointListeners.size === 0) {
    activeBreakpointMql = window.matchMedia(MOBILE_MEDIA_QUERY)
    activeBreakpointMql.addEventListener("change", handleBreakpointChange)
  }
  breakpointListeners.add(listener)
  return () => {
    if (!breakpointListeners.delete(listener)) return
    if (breakpointListeners.size === 0 && activeBreakpointMql) {
      activeBreakpointMql.removeEventListener("change", handleBreakpointChange)
      activeBreakpointMql = null
    }
  }
}

function getBreakpointSnapshot(): Breakpoint {
  if (activeBreakpointMql) return resolveBreakpoint({ mobile: activeBreakpointMql.matches })
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "unknown"
  }
  return resolveBreakpoint({ mobile: window.matchMedia(MOBILE_MEDIA_QUERY).matches })
}

function getServerBreakpointSnapshot(): Breakpoint {
  return "unknown"
}

export function useBreakpoint(): Breakpoint {
  return useSyncExternalStore(
    subscribeBreakpoint,
    getBreakpointSnapshot,
    getServerBreakpointSnapshot,
  )
}

export function useIsMobile(): boolean {
  return useBreakpoint() === "mobile"
}
