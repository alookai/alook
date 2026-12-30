"use client"

import { useEffect, useSyncExternalStore } from "react"
import type { AnyThemePackId } from "@/lib/theme/pack-contract"
import {
  ensureThemePackLoaded,
  getLoadedThemePackBundle,
  getThemePackLoadVersion,
  isThemePackLoaded,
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
  packId: AnyThemePackId | null | undefined,
): ThemePackRuntimeBundle | null {
  useThemePackLoadVersion()
  const loaded = packId ? isThemePackLoaded(packId) : true

  useEffect(() => {
    if (!packId || loaded) return
    void ensureThemePackLoaded(packId)
  }, [loaded, packId])

  return packId ? getLoadedThemePackBundle(packId) : null
}
