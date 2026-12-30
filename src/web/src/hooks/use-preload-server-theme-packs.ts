"use client"

import { useEffect, useMemo } from "react"
import { DEFAULT_THEME_PACK_ID } from "@/lib/theme/registry"
import { resolveServerThemePackSlug } from "@/lib/theme/theme-scope"
import { preloadThemePack } from "@/lib/theme/theme-styles"

export function usePreloadServerThemePacks(
  rawThemes: readonly (string | null | undefined)[] | null | undefined,
): void {
  const packIdsKey = useMemo(() => {
    if (!rawThemes || rawThemes.length === 0) return ""
    const ids = new Set<string>()
    for (const raw of rawThemes) {
      if (!raw) continue
      const packId = resolveServerThemePackSlug(raw)
      if (packId !== DEFAULT_THEME_PACK_ID) ids.add(packId)
    }
    if (ids.size === 0) return ""
    return Array.from(ids).sort().join(",")
  }, [rawThemes])

  useEffect(() => {
    if (!packIdsKey) return
    for (const packId of packIdsKey.split(",")) {
      preloadThemePack(packId)
    }
  }, [packIdsKey])
}
