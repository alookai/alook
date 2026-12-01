"use client"

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import { useTheme } from "next-themes"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  THEME_PACK_CHANGE_EVENT,
  THEME_PACK_STORAGE_KEY,
  THEME_PACKS,
  getThemePack,
  isAppThemeRoute,
  resolveEffectiveMode,
  resolveThemePackId,
  type ThemeMode,
  type ThemePackDefinition,
  type ThemePackId,
} from "./registry"
import { ALL_THEME_PACK_BODY_CLASSES, THEME_PACK_BODY_CLASSES } from "./theme-styles"

export interface ThemePackContextValue {
  packId: ThemePackId
  activePackId: ThemePackId
  pack: ThemePackDefinition
  activePack: ThemePackDefinition
  packs: readonly ThemePackDefinition[]
  isAppRoute: boolean
  effectiveMode: ThemeMode
  setPackId: (next: ThemePackId) => void
}

const DEFAULT_CONTEXT: ThemePackContextValue = {
  packId: DEFAULT_THEME_PACK_ID,
  activePackId: DEFAULT_THEME_PACK_ID,
  pack: getThemePack(DEFAULT_THEME_PACK_ID),
  activePack: getThemePack(DEFAULT_THEME_PACK_ID),
  packs: THEME_PACKS,
  isAppRoute: false,
  effectiveMode: "light",
  setPackId: () => {},
}

const ThemePackContext = createContext<ThemePackContextValue>(DEFAULT_CONTEXT)

const packListeners = new Set<() => void>()

function emitPackChange() {
  for (const listener of packListeners) listener()
}

function subscribePackStore(listener: () => void) {
  packListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === THEME_PACK_STORAGE_KEY) {
      listener()
    }
  }
  window.addEventListener("storage", onStorage)
  return () => {
    packListeners.delete(listener)
    window.removeEventListener("storage", onStorage)
  }
}

function readClientThemePackId(): ThemePackId {
  try {
    const query = new URLSearchParams(window.location.search).get("theme")
    if (query === "default") return DEFAULT_THEME_PACK_ID
    if (query) return resolveThemePackId(query)
    return resolveThemePackId(window.localStorage.getItem(THEME_PACK_STORAGE_KEY))
  } catch {
    return DEFAULT_THEME_PACK_ID
  }
}

function readServerThemePackId(): ThemePackId {
  return DEFAULT_THEME_PACK_ID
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
  const storedPackId = useSyncExternalStore(
    subscribePackStore,
    readClientThemePackId,
    readServerThemePackId,
  )
  const wasForcedRef = useRef(false)

  const packId = forcedPackId ?? storedPackId
  const isAppRoute = forcedPackId ? true : isAppThemeRoute(pathname)
  const activePackId: ThemePackId = isAppRoute ? packId : DEFAULT_THEME_PACK_ID
  const pack = getThemePack(packId)
  const activePack = getThemePack(activePackId)
  const systemMode: ThemeMode = systemTheme === "dark" || resolvedTheme === "dark" ? "dark" : "light"
  const effectiveMode = resolveEffectiveMode(activePack, hydrated ? theme : undefined, systemMode)

  const setPackId = useCallback((next: ThemePackId) => {
    const resolved = resolveThemePackId(next)
    try {
      window.localStorage.setItem(THEME_PACK_STORAGE_KEY, resolved)
    } catch {}
    emitPackChange()
  }, [])

  useLayoutEffect(() => {
    if (!hydrated && !forcedPackId) return
    const root = document.documentElement
    const body = document.body
    const targetClass = THEME_PACK_BODY_CLASSES[activePackId]
    const prevPackAttr = root.getAttribute(THEME_PACK_ATTR)

    root.setAttribute(THEME_PACK_ATTR, activePackId)

    for (const cls of ALL_THEME_PACK_BODY_CLASSES) {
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
  }, [activePack, activePackId, effectiveMode, forcedPackId, hydrated])

  const value = useMemo<ThemePackContextValue>(
    () => ({
      packId,
      activePackId,
      pack,
      activePack,
      packs: THEME_PACKS,
      isAppRoute,
      effectiveMode,
      setPackId,
    }),
    [activePack, activePackId, effectiveMode, isAppRoute, pack, packId, setPackId],
  )

  return <ThemePackContext.Provider value={value}>{children}</ThemePackContext.Provider>
}

export function useThemePack(): ThemePackContextValue {
  return useContext(ThemePackContext)
}
