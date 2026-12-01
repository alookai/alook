import technostalgia from "@/components/brand/technostalgia.module.css"
import vercel from "@/components/brand/vercel.module.css"
import type { ThemePackId } from "./registry"

export const THEME_PACK_BODY_CLASSES: Readonly<Record<ThemePackId, string>> = {
  technostalgia: technostalgia.theme,
  vercel: vercel.theme,
}

export const ALL_THEME_PACK_BODY_CLASSES: readonly string[] = Array.from(
  new Set(Object.values(THEME_PACK_BODY_CLASSES).filter(Boolean)),
)
