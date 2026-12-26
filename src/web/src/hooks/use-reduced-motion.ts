"use client"

import { useEffect, useSyncExternalStore, type MouseEvent } from "react"
import { useTheme } from "next-themes"
import type { ThemeMode } from "@/lib/theme/registry-core"
import type { ThemeRippleOrigin } from "@/lib/theme/theme-ripple"

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"
const SYSTEM_COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)"
const CHANGE_EVENT = "change"

const reducedMotionListeners = new Set<() => void>()
let activeReducedMotionMql: MediaQueryList | null = null

function handleReducedMotionChange() {
  for (const listener of reducedMotionListeners) listener()
}

function subscribeReducedMotion(listener: () => void): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => {}
  if (!reducedMotionListeners.size) {
    activeReducedMotionMql = window.matchMedia(REDUCED_MOTION_QUERY)
    activeReducedMotionMql.addEventListener(CHANGE_EVENT, handleReducedMotionChange)
  }
  reducedMotionListeners.add(listener)
  return () => {
    if (reducedMotionListeners.delete(listener) && !reducedMotionListeners.size && activeReducedMotionMql) {
      activeReducedMotionMql.removeEventListener(CHANGE_EVENT, handleReducedMotionChange)
      activeReducedMotionMql = null
    }
  }
}

function getReducedMotionSnapshot(): boolean {
  const mql = activeReducedMotionMql ?? (typeof window !== "undefined" ? window.matchMedia?.(REDUCED_MOTION_QUERY) : undefined)
  return Boolean(mql?.matches)
}

export function useReducedMotion() {
  return useSyncExternalStore(subscribeReducedMotion, getReducedMotionSnapshot, () => false)
}

type ThemeRippleRunner = (typeof import("@/lib/theme/theme-ripple"))["runThemeRippleTransition"]

let loadedRipple: ThemeRippleRunner | null = null
let pendingRipple: Promise<ThemeRippleRunner | null> | null = null

export function preloadThemeRipple(): Promise<ThemeRippleRunner | null> {
  return (pendingRipple ??= import("@/lib/theme/theme-ripple").then(
    (m) => (loadedRipple = m.runThemeRippleTransition),
    () => (pendingRipple = null),
  ))
}

function runThemeRipple(nextMode: ThemeMode, apply: () => void, origin?: ThemeRippleOrigin): void {
  const opts = { nextMode, apply, origin }
  if (loadedRipple) loadedRipple(opts)
  else void preloadThemeRipple().then((run) => (run ? run(opts) : apply()))
}

export function toggleThemeRipple(
  resolvedTheme: string | undefined,
  setTheme: (theme: string) => void,
  event: MouseEvent<HTMLButtonElement>,
): void {
  const nextMode: ThemeMode = resolvedTheme === "dark" ? "light" : "dark"
  // Snapshot origin synchronously before async module load; React nulls currentTarget after dispatch.
  const x = event.clientX
  const y = event.clientY
  const rect = x || y ? null : event.currentTarget?.getBoundingClientRect()
  runThemeRipple(
    nextMode,
    () => setTheme(nextMode),
    x || y
      ? { x, y }
      : rect && (rect.width || rect.height)
        ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
        : undefined,
  )
}

export function useThemeRippleTrigger() {
  const { resolvedTheme, setTheme } = useTheme()
  return [
    resolvedTheme,
    {
      onPointerEnter: preloadThemeRipple,
      onFocus: preloadThemeRipple,
      onClick: toggleThemeRipple.bind(null, resolvedTheme, setTheme),
    },
  ] as const
}

type LegacyMediaQueryListener = (this: MediaQueryList, ev: MediaQueryListEvent) => unknown

interface WrappedMediaQueryTarget {
  addEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) => void
  removeEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) => void
  addListener?: (listener: LegacyMediaQueryListener | null) => void
  removeListener?: (listener: LegacyMediaQueryListener | null) => void
}

let bridgeCount = 0
let activeSystemCount = 0
let origMatchMedia: typeof window.matchMedia | null = null
let wrappedMatchMedia: typeof window.matchMedia | null = null
const wrappedSystemMqls = new WeakSet<MediaQueryList>()

function wrapSystemMql(mql: MediaQueryList): MediaQueryList {
  if (wrappedSystemMqls.has(mql)) return mql
  wrappedSystemMqls.add(mql)

  const map = new Map<unknown, EventListener>()
  const target = mql as WrappedMediaQueryTarget

  for (const add of [true, false]) {
    const prefix = add ? "add" : "remove"
    const evKey = `${prefix}EventListener` as const
    const lgKey = `${prefix}Listener` as const
    const std = target[evKey]
    const leg = target[lgKey]
    const wrapped = (
      type: string,
      fn: LegacyMediaQueryListener | EventListenerOrEventListenerObject | null,
      opts?: boolean | EventListenerOptions,
    ) => {
      if (!fn) return
      let cb = fn as EventListener
      if (type === CHANGE_EVENT) {
        cb = map.get(fn) ?? (add
          ? ((ev: Event) => {
              const e = ev as MediaQueryListEvent
              const call = () => (typeof fn === "function" ? fn.call(mql, e) : fn.handleEvent(e))
              if (activeSystemCount) runThemeRipple(e.matches ? "dark" : "light", call)
              else call()
            })
          : cb)
        if (add) map.set(fn, cb)
        else map.delete(fn)
      }
      if (std) std.call(mql, type, cb, opts)
      else leg?.call(mql, cb as LegacyMediaQueryListener)
    }
    target[lgKey] = (fn) => wrapped(CHANGE_EVENT, fn)
    if (std) target[evKey] = wrapped
  }

  return mql
}

export function SystemThemeRippleBridge() {
  const { theme, forcedTheme, themes } = useTheme()
  const enabled = !forcedTheme && themes.includes("system")

  useEffect(() => {
    if (!enabled || theme !== "system") return
    activeSystemCount++
    return () => {
      activeSystemCount--
    }
  }, [enabled, theme])

  // Child useEffect inside NextThemesProvider runs strictly before NextThemesProvider's
  // parent useEffect calls window.matchMedia("(prefers-color-scheme: dark)").addListener().
  useEffect(() => {
    const win = window
    if (!enabled || !win.matchMedia) return
    if (!bridgeCount++) {
      const base = (origMatchMedia = win.matchMedia)
      win.matchMedia = wrappedMatchMedia = ((q: string) => {
        const mql = base.call(win, q)
        return q === SYSTEM_COLOR_SCHEME_QUERY && mql ? wrapSystemMql(mql) : mql
      }) as typeof window.matchMedia
    }

    return () => {
      if (!--bridgeCount) {
        if (origMatchMedia && win.matchMedia === wrappedMatchMedia) win.matchMedia = origMatchMedia
        origMatchMedia = wrappedMatchMedia = null
      }
    }
  }, [enabled])

  return null
}
