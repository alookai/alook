"use client"

import { useEffect, useSyncExternalStore, type MouseEvent } from "react"
import { useTheme } from "next-themes"
import type { ThemeMode } from "@/lib/theme/registry-core"
import type { ThemeRippleOrigin } from "@/lib/theme/theme-ripple"

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"
const SYSTEM_COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)"

const reducedMotionListeners = new Set<() => void>()
let activeReducedMotionMql: MediaQueryList | null = null

function handleReducedMotionChange() {
  for (const listener of reducedMotionListeners) listener()
}

function subscribeReducedMotion(listener: () => void): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => {}
  if (!reducedMotionListeners.size) {
    activeReducedMotionMql = window.matchMedia(REDUCED_MOTION_QUERY)
    activeReducedMotionMql.addEventListener("change", handleReducedMotionChange)
  }
  reducedMotionListeners.add(listener)
  return () => {
    if (reducedMotionListeners.delete(listener) && !reducedMotionListeners.size && activeReducedMotionMql) {
      activeReducedMotionMql.removeEventListener("change", handleReducedMotionChange)
      activeReducedMotionMql = null
    }
  }
}

function getReducedMotionSnapshot(): boolean {
  return activeReducedMotionMql
    ? activeReducedMotionMql.matches
    : typeof window !== "undefined" && Boolean(window.matchMedia?.(REDUCED_MOTION_QUERY).matches)
}

export function useReducedMotion() {
  return useSyncExternalStore(subscribeReducedMotion, getReducedMotionSnapshot, () => false)
}

type ThemeRippleRunner = (typeof import("@/lib/theme/theme-ripple"))["runThemeRippleTransition"]

let loadedRipple: ThemeRippleRunner | null = null
let pendingRipple: Promise<ThemeRippleRunner> | null = null

export function loadThemeRipple(): Promise<ThemeRippleRunner> {
  return (pendingRipple ??= import("@/lib/theme/theme-ripple").then(
    (m) => (loadedRipple = m.runThemeRippleTransition),
  ))
}

function runThemeRipple(nextMode: ThemeMode, apply: () => void, origin?: ThemeRippleOrigin): void {
  const opts = { nextMode, apply, origin }
  if (loadedRipple) loadedRipple(opts)
  else void loadThemeRipple().then((run) => run(opts), apply)
}

export function toggleThemeRipple(
  resolvedTheme: string | undefined,
  setTheme: (theme: string) => void,
  origin: MouseEvent<HTMLButtonElement>,
): void {
  const nextMode: ThemeMode = resolvedTheme === "dark" ? "light" : "dark"
  runThemeRipple(nextMode, () => setTheme(nextMode), origin)
}

type LegacyMediaQueryListener = (this: MediaQueryList, ev: MediaQueryListEvent) => unknown

interface LegacyMediaQueryTarget {
  addListener?: (listener: LegacyMediaQueryListener | null) => void
  removeListener?: (listener: LegacyMediaQueryListener | null) => void
}

let bridgeCount = 0
let activeSystemCount = 0
let origMatchMedia: typeof window.matchMedia | null = null
let wrappedMatchMedia: typeof window.matchMedia | null = null

function wrapSystemMql(mql: MediaQueryList): MediaQueryList {
  const map = new Map<unknown, EventListener>()
  const legacy = mql as Partial<Pick<MediaQueryList, "addEventListener" | "removeEventListener">> & LegacyMediaQueryTarget
  const { addEventListener: addEv, removeEventListener: remEv, addListener: addLg, removeListener: remLg } = legacy

  const bind = (
    add: boolean,
    std: MediaQueryList["addEventListener"] | undefined,
    leg: LegacyMediaQueryTarget["addListener"] | undefined,
  ) => (
    type: string,
    fn: LegacyMediaQueryListener | EventListenerOrEventListenerObject | null,
    opts?: boolean | AddEventListenerOptions,
  ) => {
    if (!fn) return
    let cb = fn as EventListener
    if (type === "change") {
      cb = map.get(fn) ?? (add
        ? ((ev: Event) => {
            const e = ev as MediaQueryListEvent
            const call = () => (typeof fn === "function" ? fn.call(mql, e) : fn.handleEvent(e))
            if (activeSystemCount > 0) runThemeRipple(e.matches ? "dark" : "light", call)
            else call()
          })
        : cb)
      if (add) map.set(fn, cb)
      else map.delete(fn)
    }
    if (std) std.call(mql, type, cb, opts)
    else leg?.call(mql, cb as LegacyMediaQueryListener)
  }

  const addFn = bind(true, addEv, addLg)
  const remFn = bind(false, remEv, remLg)
  legacy.addListener = (fn) => addFn("change", fn)
  legacy.removeListener = (fn) => remFn("change", fn)
  if (addEv) mql.addEventListener = addFn
  if (remEv) mql.removeEventListener = remFn
  return mql
}

export function SystemThemeRippleBridge() {
  const { theme, forcedTheme, themes } = useTheme()
  const enabled = !forcedTheme && themes.includes("system")

  useEffect(() => {
    if (!enabled || theme !== "system") return
    activeSystemCount += 1
    return () => {
      activeSystemCount -= 1
    }
  }, [enabled, theme])

  // Child useEffect inside NextThemesProvider runs strictly before NextThemesProvider's
  // parent useEffect calls window.matchMedia("(prefers-color-scheme: dark)").addListener().
  useEffect(() => {
    if (!enabled || !window.matchMedia) return
    if (!bridgeCount++) {
      const base = (origMatchMedia = window.matchMedia)
      window.matchMedia = wrappedMatchMedia = ((q: string) => {
        const mql = base.call(window, q)
        return q === SYSTEM_COLOR_SCHEME_QUERY && mql ? wrapSystemMql(mql) : mql
      }) as typeof window.matchMedia
    }

    return () => {
      if (!--bridgeCount && origMatchMedia) {
        if (window.matchMedia === wrappedMatchMedia) window.matchMedia = origMatchMedia
        origMatchMedia = wrappedMatchMedia = null
      }
    }
  }, [enabled])

  return null
}
