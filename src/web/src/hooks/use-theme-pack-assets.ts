"use client"

import { useEffect, useMemo, useSyncExternalStore } from "react"
import { parseServerThemeConfig } from "@alook/shared/server-theme"
import {
  DEFAULT_THEME_PACK_ID,
  resolveThemePackId,
  type ThemePackId,
} from "@/lib/theme/registry"
import {
  ensureThemePackLoaded,
  getLoadedThemePackBundle,
  getThemePackLoadVersion,
  isThemePackLoaded,
  preloadThemePack,
  subscribeThemePackLoads,
  type ThemePackRuntimeBundle,
} from "@/lib/theme/theme-styles"

function readServerVersion(): number {
  return 0
}

export function useThemePackLoadVersion(): number {
  return useSyncExternalStore(
    subscribeThemePackLoads,
    getThemePackLoadVersion,
    readServerVersion,
  )
}

export function useEnsureThemePack(
  packId: ThemePackId | null | undefined,
): ThemePackRuntimeBundle | null {
  useThemePackLoadVersion()
  const loaded = packId ? isThemePackLoaded(packId) : true

  useEffect(() => {
    if (!packId || loaded) return
    void ensureThemePackLoaded(packId)
  }, [loaded, packId])

  return packId ? getLoadedThemePackBundle(packId) : null
}

export function usePreloadServerThemePacks(
  rawThemes: readonly (string | null | undefined)[] | null | undefined,
): void {
  const packIdsKey = useMemo(() => {
    if (!rawThemes || rawThemes.length === 0) return ""
    const ids = new Set<ThemePackId>()
    for (const raw of rawThemes) {
      if (!raw) continue
      const parsed = parseServerThemeConfig(raw)
      if (!parsed) continue
      const packId = resolveThemePackId(parsed.pack)
      if (packId !== DEFAULT_THEME_PACK_ID) ids.add(packId)
    }
    if (ids.size === 0) return ""
    return Array.from(ids).sort().join(",")
  }, [rawThemes])

  useEffect(() => {
    if (!packIdsKey) return
    for (const packId of packIdsKey.split(",") as ThemePackId[]) {
      preloadThemePack(packId)
    }
  }, [packIdsKey])
}
