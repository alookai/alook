"use client"

import type { AnyThemePackId } from "./pack-contract"
import type { ThemePackDecorations } from "./theme-styles"
import { useEnsureThemePack } from "@/hooks/use-theme-pack-assets"

export type { ThemePackDecorations }

export function useThemePackDecorations(
  packId: AnyThemePackId | null | undefined,
): ThemePackDecorations | null {
  return useEnsureThemePack(packId)?.decorations ?? null
}
