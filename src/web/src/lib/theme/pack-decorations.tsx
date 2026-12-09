"use client"

import type { ThemePackId } from "./registry"
import type { ThemePackDecorations } from "./theme-styles"
import { useEnsureThemePack } from "@/hooks/use-theme-pack-assets"

export type { ThemePackDecorations }

export function useThemePackDecorations(
  packId: ThemePackId | null | undefined,
): ThemePackDecorations | null {
  return useEnsureThemePack(packId)?.decorations ?? null
}
