"use client"

import { useEffect, useMemo } from "react"
import { DEFAULT_THEME_PACK_ID, type ThemePackId } from "@/lib/theme/registry"
import { resolveServerThemePackId } from "@/lib/theme/theme-scope"
import { preloadThemePack } from "@/lib/theme/theme-styles"

export function usePreloadServerThemePacks(
  rawThemes: readonly (string | null | undefined)[] | null | undefined,
): void {
  const packIdsKey = useMemo(() => {
    if (!rawThemes || rawThemes.length === 0) return ""
    const ids = new Set<ThemePackId>()
    for (const raw of rawThemes) {
      if (!raw) continue
      const packId = resolveServerThemePackId(raw)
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
