"use client"

import { createContext, useContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import { useTheme } from "next-themes"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import {
  CLEAN_WARM_STARTUP_BACKGROUND,
  DEFAULT_THEME_PACK_ID,
  PERSONAL_STYLE_ATTR,
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  THEME_PACK_CHANGE_EVENT,
  getThemePackRuntimeMeta,
  isAppThemeRoute,
  resolveEffectiveMode,
  type ThemeMode,
  type ThemePackId,
} from "./registry-core"
import {
  DEFAULT_THEME_PACK_BODY_CLASS,
  getLoadedThemePackBodyClass,
  getLoadedThemePackBodyClasses,
} from "./theme-styles"
import { useEnsureThemePack } from "@/hooks/use-theme-pack-assets"

interface ThemePackContextValue {
  packId: ThemePackId
  activePackId: ThemePackId
  bodyClass: string
  isAppRoute: boolean
  effectiveMode: ThemeMode
}

const DEFAULT_CONTEXT: ThemePackContextValue = {
  packId: DEFAULT_THEME_PACK_ID,
  activePackId: DEFAULT_THEME_PACK_ID,
  bodyClass: DEFAULT_THEME_PACK_BODY_CLASS,
  isAppRoute: false,
  effectiveMode: "light",
}

const ThemePackContext = createContext<ThemePackContextValue>(DEFAULT_CONTEXT)

const scopedHostListeners = new Set<() => void>()
let scopedHostCount = 0

function emitScopedHostChange() {
  for (const listener of scopedHostListeners) listener()
}

function subscribeScopedHostStore(listener: () => void) {
  scopedHostListeners.add(listener)
  return () => {
    scopedHostListeners.delete(listener)
  }
}

function readScopedHostActive(): boolean {
  return scopedHostCount > 0
}

function readServerScopedHostActive(): boolean {
  return false
}

function subscribeRootPersonalStyle(listener: () => void) {
  window.addEventListener(THEME_PACK_CHANGE_EVENT, listener)
  const observer = new MutationObserver(listener)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [PERSONAL_STYLE_ATTR],
  })
  return () => {
    window.removeEventListener(THEME_PACK_CHANGE_EVENT, listener)
    observer.disconnect()
  }
}

function readRootPersonalStyle(): string | null {
  return document.documentElement.getAttribute(PERSONAL_STYLE_ATTR)
}

function readServerRootPersonalStyle(): string | null {
  return null
}

export function useScopedThemeHost(enabled = true) {
  useLayoutEffect(() => {
    if (!enabled) return
    scopedHostCount += 1
    emitScopedHostChange()
    return () => {
      scopedHostCount = Math.max(0, scopedHostCount - 1)
      emitScopedHostChange()
    }
  }, [enabled])
}

export function ThemePackProvider({
  children,
  forcedPackId,
}: {
  children: ReactNode
  forcedPackId?: ThemePackId
}) {
  const pathname = usePathname()
  const hydrated = useHydratedClient()
  const { theme, resolvedTheme, systemTheme } = useTheme()
  const scopedHostActive = useSyncExternalStore(
    subscribeScopedHostStore,
    readScopedHostActive,
    readServerScopedHostActive,
  )
  const rootStyle = useSyncExternalStore(
    subscribeRootPersonalStyle,
    readRootPersonalStyle,
    readServerRootPersonalStyle,
  )
  const wasForcedRef = useRef(false)
  const prevModeRef = useRef<ThemeMode | null>(null)

  // Personal shell always stays on the default theme pack (Light / Dark / System);
  // server themes are scoped exclusively inside ThemeScopeProvider per server.
  const packId = forcedPackId ?? DEFAULT_THEME_PACK_ID
  const isAppRoute = forcedPackId ? true : isAppThemeRoute(pathname)
  const activePackId: ThemePackId = isAppRoute ? packId : DEFAULT_THEME_PACK_ID
  const activePack = getThemePackRuntimeMeta(activePackId)
  const loadedActiveBundle = useEnsureThemePack(activePackId)
  const activePackBodyClass = loadedActiveBundle?.bodyClass ?? getLoadedThemePackBodyClass(activePackId)
  const bodyClass = isAppRoute && rootStyle === "clean-warm" ? "" : activePackBodyClass
  const systemMode: ThemeMode =
    hydrated && (systemTheme === "dark" || resolvedTheme === "dark") ? "dark" : "light"
  const effectiveMode = resolveEffectiveMode(activePack, hydrated ? theme : undefined, systemMode)

  useLayoutEffect(() => {
    if (!hydrated && !forcedPackId) return
    const root = document.documentElement
    const body = document.body
    const style = root.getAttribute(PERSONAL_STYLE_ATTR)
    const targetClass = scopedHostActive || (isAppRoute && style === "clean-warm") ? "" : activePackBodyClass
    const prevPackAttr = root.getAttribute(THEME_PACK_ATTR)

    if (prevPackAttr !== activePackId) {
      root.setAttribute(THEME_PACK_ATTR, activePackId)
    }
    if (!isAppRoute && style) {
      root.removeAttribute(PERSONAL_STYLE_ATTR)
      root.removeAttribute("data-alook-preset")
    }

    for (const cls of getLoadedThemePackBodyClasses()) {
      if (cls !== targetClass && body.classList.contains(cls)) {
        body.classList.remove(cls)
      }
    }
    if (targetClass && !body.classList.contains(targetClass)) {
      body.classList.add(targetClass)
    }

    const modeForced = activePack.supportedModes.length === 1
    if (modeForced || wasForcedRef.current) {
      const dark = effectiveMode === "dark"
      root.classList.toggle("dark", dark)
      root.classList.toggle("light", !dark)
      root.setAttribute(THEME_MODE_ATTR, effectiveMode)
      root.setAttribute("data-tn-mode", effectiveMode)
      root.style.colorScheme = effectiveMode
    }
    wasForcedRef.current = modeForced

    const prevMode = prevModeRef.current
    prevModeRef.current = effectiveMode
    const prevStartupBg = root.style.getPropertyValue("--app-startup-background")
    const modeFallbackBg =
      style === "clean-warm"
        ? CLEAN_WARM_STARTUP_BACKGROUND[effectiveMode]
        : activePack.startupBackground[effectiveMode]
    const prevModeFallbackBg =
      prevMode === null
        ? null
        : style === "clean-warm"
          ? CLEAN_WARM_STARTUP_BACKGROUND[prevMode]
          : activePack.startupBackground[prevMode]
    const nextStartupBg =
      isAppRoute && style && prevStartupBg && (prevMode === effectiveMode || prevStartupBg !== prevModeFallbackBg)
        ? prevStartupBg
        : modeFallbackBg
    if (prevStartupBg !== nextStartupBg) {
      root.style.setProperty("--app-startup-background", nextStartupBg)
    }

    if (prevPackAttr !== activePackId || modeForced || prevStartupBg !== nextStartupBg) {
      window.dispatchEvent(new CustomEvent(THEME_PACK_CHANGE_EVENT, { detail: { packId: activePackId, mode: effectiveMode } }))
    }
  }, [
    activePack,
    activePackBodyClass,
    activePackId,
    effectiveMode,
    forcedPackId,
    hydrated,
    isAppRoute,
    rootStyle,
    scopedHostActive,
  ])

  const value = useMemo<ThemePackContextValue>(
    () => ({
      packId,
      activePackId,
      bodyClass,
      isAppRoute,
      effectiveMode,
    }),
    [activePackId, bodyClass, effectiveMode, isAppRoute, packId],
  )

  return <ThemePackContext.Provider value={value}>{children}</ThemePackContext.Provider>
}

export function useThemePack(): ThemePackContextValue {
  return useContext(ThemePackContext)
}
