"use client"

import { createContext, useContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import { useTheme } from "next-themes"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  THEME_PACK_CHANGE_EVENT,
  getThemePack,
  isAppThemeRoute,
  resolveEffectiveMode,
  type ThemeMode,
  type ThemePackDefinition,
  type ThemePackId,
} from "./registry"
import {
  getLoadedThemePackBodyClass,
  getLoadedThemePackBodyClasses,
} from "./theme-styles"
import { useEnsureThemePack } from "@/hooks/use-theme-pack-assets"

interface ThemePackContextValue {
  packId: ThemePackId
  activePackId: ThemePackId
  pack: ThemePackDefinition
  activePack: ThemePackDefinition
  isAppRoute: boolean
  effectiveMode: ThemeMode
}

const DEFAULT_CONTEXT: ThemePackContextValue = {
  packId: DEFAULT_THEME_PACK_ID,
  activePackId: DEFAULT_THEME_PACK_ID,
  pack: getThemePack(DEFAULT_THEME_PACK_ID),
  activePack: getThemePack(DEFAULT_THEME_PACK_ID),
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
  const wasForcedRef = useRef(false)

  // Personal shell always stays on the default theme pack (Light / Dark / System);
  // server themes are scoped exclusively inside ThemeScopeProvider per server.
  const packId = forcedPackId ?? DEFAULT_THEME_PACK_ID
  const isAppRoute = forcedPackId ? true : isAppThemeRoute(pathname)
  const activePackId: ThemePackId = isAppRoute ? packId : DEFAULT_THEME_PACK_ID
  const pack = getThemePack(packId)
  const activePack = getThemePack(activePackId)
  const loadedActiveBundle = useEnsureThemePack(activePackId)
  const activePackBodyClass = loadedActiveBundle?.bodyClass ?? getLoadedThemePackBodyClass(activePackId)
  const systemMode: ThemeMode = systemTheme === "dark" || resolvedTheme === "dark" ? "dark" : "light"
  const effectiveMode = resolveEffectiveMode(activePack, hydrated ? theme : undefined, systemMode)

  useLayoutEffect(() => {
    if (!hydrated && !forcedPackId) return
    const root = document.documentElement
    const body = document.body
    const targetClass = scopedHostActive ? "" : activePackBodyClass
    const prevPackAttr = root.getAttribute(THEME_PACK_ATTR)

    root.setAttribute(THEME_PACK_ATTR, activePackId)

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

    const prevStartupBg = root.style.getPropertyValue("--app-startup-background")
    const nextStartupBg = activePack.startupBackground[effectiveMode]
    root.style.setProperty("--app-startup-background", nextStartupBg)

    if (prevPackAttr !== activePackId || modeForced || prevStartupBg !== nextStartupBg) {
      window.dispatchEvent(new CustomEvent(THEME_PACK_CHANGE_EVENT, { detail: { packId: activePackId, mode: effectiveMode } }))
    }
  }, [activePack, activePackBodyClass, activePackId, effectiveMode, forcedPackId, hydrated, scopedHostActive])

  const value = useMemo<ThemePackContextValue>(
    () => ({
      packId,
      activePackId,
      pack,
      activePack,
      isAppRoute,
      effectiveMode,
    }),
    [activePack, activePackId, effectiveMode, isAppRoute, pack, packId],
  )

  return <ThemePackContext.Provider value={value}>{children}</ThemePackContext.Provider>
}

export function useThemePack(): ThemePackContextValue {
  return useContext(ThemePackContext)
}
