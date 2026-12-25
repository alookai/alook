export const PERSONAL_APPEARANCE_STORAGE_KEY = "alook-personal-appearance:v1"
export const PERSONAL_STYLE_ATTR = "data-alook-style"
export const PERSONAL_PRESET_ATTR = "data-alook-preset"
export const THEME_SWITCHING_ATTR = "data-theme-switching"

export type PersonalStylePack = "technostalgia" | "clean-warm"
export type PersonalPalettePresetId =
  | "cobalt"
  | "terracotta"
  | "matcha"
  | "amber"
  | "slate"
  | "plum"
export type GlobalServerThemePolicy = "follow" | "accent-only" | "personal-only"

export const DEFAULT_PERSONAL_STYLE_PACK: PersonalStylePack = "technostalgia"
export const DEFAULT_PERSONAL_PRESET_ID: PersonalPalettePresetId = "cobalt"
export const CLEAN_WARM_STARTUP_BACKGROUND: Readonly<{ light: string; dark: string }> = {
  light: "#ffffff",
  dark: "#0d0f12",
}
