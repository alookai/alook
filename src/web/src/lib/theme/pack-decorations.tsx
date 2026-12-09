"use client"

import type { ThemePackId } from "./registry"
import {
  getLoadedThemePackDecorations,
  type ThemePackDecorations,
} from "./theme-styles"
import { useEnsureThemePack } from "./use-theme-pack-assets"

export type { ThemePackDecorations }

export function getThemePackDecorations(
  packId: ThemePackId,
): ThemePackDecorations | null {
  return getLoadedThemePackDecorations(packId)
}

export function useThemePackDecorations(
  packId: ThemePackId | null | undefined,
): ThemePackDecorations | null {
  return useEnsureThemePack(packId)?.decorations ?? null
}
