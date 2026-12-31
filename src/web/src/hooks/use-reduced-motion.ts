"use client"

import { useEffect, useSyncExternalStore, type MouseEvent } from "react"
import { useTheme } from "next-themes"
import type { ThemeRippleOrigin } from "@/lib/theme/theme-ripple"

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"
const SYSTEM_COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)"
const CHANGE_EVENT = "change"

const reducedMotionListeners = new Set<() => void>()
let activeReducedMotionMql: MediaQueryList | null = null

const queryMedia = (query: string) =>
  typeof window !== "undefined" ? window.matchMedia?.(query) : undefined

function handleReducedMotionChange() {
  for (const listener of reducedMotionListeners) listener()
}

function subscribeReducedMotion(listener: () => void): () => void {
  const mql = activeReducedMotionMql ?? queryMedia(REDUCED_MOTION_QUERY)
  if (!mql) return () => {}
  if (!reducedMotionListeners.size) {
    activeReducedMotionMql = mql
    mql.addEventListener(CHANGE_EVENT, handleReducedMotionChange)
  }
  reducedMotionListeners.add(listener)
  return () => {
    if (reducedMotionListeners.delete(listener) && !reducedMotionListeners.size) {
      mql.removeEventListener(CHANGE_EVENT, handleReducedMotionChange)
      activeReducedMotionMql = null
    }
  }
}

function getReducedMotionSnapshot(): boolean {
  return Boolean((activeReducedMotionMql ?? queryMedia(REDUCED_MOTION_QUERY))?.matches)
}

export function useReducedMotion() {
  return useSyncExternalStore(subscribeReducedMotion, getReducedMotionSnapshot, () => false)
}

type ThemeRippleRunner = (typeof import("@/lib/theme/theme-ripple"))["default"]
type PendingRippleIntent = {
  dark: boolean
  apply: () => void
  origin?: ThemeRippleOrigin
}

let loadedRipple: ThemeRippleRunner | null = null
let pendingRipple: Promise<ThemeRippleRunner | null> | null = null
let queuedRipple: PendingRippleIntent | null = null

export function preloadThemeRipple(): Promise<ThemeRippleRunner | null> {
  return (pendingRipple ??= import("@/lib/theme/theme-ripple").then(
    (m) => (loadedRipple = m.default),
    () => (pendingRipple = null),
  ))
}

function dispatchRipple(dark: boolean, apply: () => void, origin?: ThemeRippleOrigin): void {
  if (loadedRipple) {
    queuedRipple = null
    loadedRipple(dark, apply, origin)
    return
  }
  const shouldSchedule = queuedRipple === null
  queuedRipple = { dark, apply, origin }
  if (!shouldSchedule) return
  void preloadThemeRipple().then((run) => {
    const intent = queuedRipple
    queuedRipple = null
    if (!intent) return
    if (run) run(intent.dark, intent.apply, intent.origin)
    else intent.apply()
  })
}

export function toggleThemeRipple(
  resolvedTheme: string | undefined,
  setTheme: (theme: string) => void,
  event: MouseEvent<HTMLButtonElement>,
): void {
  const dark = resolvedTheme !== "dark"
  const { clientX: x, clientY: y } = event
  // Snapshot origin synchronously before async chunk load; React nulls currentTarget after dispatch,
  // while getBoundingClientRect() returns a detached DOMRect resolved to its center in theme-ripple.ts.
  dispatchRipple(
    dark,
    () => setTheme(dark ? "dark" : "light"),
    x || y ? { x, y } : event.currentTarget?.getBoundingClientRect(),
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
let restoreMatchMedia: (() => void) | null = null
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
              if (bridgeCount) dispatchRipple(e.matches, call)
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
  const { theme, forcedTheme, systemTheme } = useTheme()
  const active = !forcedTheme && theme === "system" && Boolean(systemTheme)

  // Child useEffect inside NextThemesProvider runs strictly before NextThemesProvider's
  // parent useEffect calls window.matchMedia("(prefers-color-scheme: dark)").addListener()
  // on mount and whenever theme/forcedTheme changes.
  useEffect(() => {
    const win = window
    const base = win.matchMedia
    if (!active || !base) return
    if (!bridgeCount++) {
      const wrapped: typeof window.matchMedia = (q) => {
        const mql = base.call(win, q)
        return q === SYSTEM_COLOR_SCHEME_QUERY && mql ? wrapSystemMql(mql) : mql
      }
      win.matchMedia = wrapped
      restoreMatchMedia = () => {
        if (win.matchMedia === wrapped) win.matchMedia = base
      }
    }

    return () => {
      if (!--bridgeCount) {
        restoreMatchMedia?.()
        restoreMatchMedia = null
      }
    }
  }, [active])

  return null
}
