export const THEME_PACK_ATTR = "data-alook-theme"
export const THEME_MODE_ATTR = "data-color-mode"
export const THEME_PACK_CHANGE_EVENT = "alook:theme-pack-change"

export type ThemeMode = "light" | "dark"
type ThemePreference = ThemeMode | "system"
export type ThemePackId = "technostalgia" | "shipmas" | "ai-builders"

export const DEFAULT_THEME_PACK_ID: ThemePackId = "technostalgia"

export interface ThemePackRuntimeMeta {
  readonly id: ThemePackId
  readonly supportedModes: readonly ThemeMode[]
  readonly defaultMode: ThemeMode
  readonly startupBackground: Readonly<Record<ThemeMode, string>>
}

export const THEME_PACK_RUNTIME_META: Readonly<Record<ThemePackId, ThemePackRuntimeMeta>> = {
  technostalgia: {
    id: "technostalgia",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#faf6ee",
      dark: "#000000",
    },
  },
  shipmas: {
    id: "shipmas",
    supportedModes: ["dark"],
    defaultMode: "dark",
    startupBackground: {
      light: "#0f0d09",
      dark: "#0f0d09",
    },
  },
  "ai-builders": {
    id: "ai-builders",
    supportedModes: ["dark"],
    defaultMode: "dark",
    startupBackground: {
      light: "#05070b",
      dark: "#05070b",
    },
  },
}

export function getThemePackRuntimeMeta(id: ThemePackId): ThemePackRuntimeMeta {
  return THEME_PACK_RUNTIME_META[id] ?? THEME_PACK_RUNTIME_META[DEFAULT_THEME_PACK_ID]
}

export function packSupportsMode(
  pack: Pick<ThemePackRuntimeMeta, "supportedModes">,
  mode: ThemeMode,
): boolean {
  return pack.supportedModes.includes(mode)
}

export function resolveEffectiveMode(
  pack: Pick<ThemePackRuntimeMeta, "supportedModes" | "defaultMode">,
  preference: ThemePreference | string | undefined,
  systemMode: ThemeMode,
): ThemeMode {
  if (pack.supportedModes.length === 1) {
    return pack.supportedModes[0]!
  }
  const candidate: ThemeMode =
    preference === "light" || preference === "dark" ? preference : systemMode
  return packSupportsMode(pack, candidate) ? candidate : pack.defaultMode
}

export function isAppThemeRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false
  return (
    pathname === "/c" ||
    pathname.startsWith("/c/") ||
    pathname === "/demo" ||
    pathname.startsWith("/demo/") ||
    pathname === "/brand-visual" ||
    pathname.startsWith("/brand-visual/")
  )
}
