import {
  THEME_PALETTE_PRESET_IDS,
  THEME_PALETTE_PRESETS,
  derivePaletteTokens,
  type ThemePalettePreset,
  type ThemePalettePresetId,
} from "@alook/shared/server-theme"
import { compilePaletteInlineStyle } from "./pack-contract"
import type { ThemeMode } from "./registry"
import {
  CLEAN_WARM_STARTUP_BACKGROUND,
  DEFAULT_PERSONAL_PRESET_ID,
  DEFAULT_PERSONAL_STYLE_PACK,
  readPersonalAppearance,
  writePersonalAppearance,
  type GlobalServerThemePolicy,
  type PersonalAppearanceCache,
  type PersonalPalettePresetId,
  type PersonalStylePack,
} from "./personal-appearance"

export interface PersonalPaletteSpecimen {
  readonly id: PersonalPalettePresetId
  readonly code: string
  readonly label: string
  readonly preset: ThemePalettePreset
}

const SPECIMEN_CODES: Readonly<Record<ThemePalettePresetId, string>> = {
  cobalt: "AL-01",
  terracotta: "AL-02",
  matcha: "AL-03",
  amber: "AL-04",
  slate: "AL-05",
  plum: "AL-06",
}

export const PERSONAL_PALETTE_SPECIMENS: readonly PersonalPaletteSpecimen[] =
  THEME_PALETTE_PRESET_IDS.map((id) => ({
    id,
    code: SPECIMEN_CODES[id],
    label: THEME_PALETTE_PRESETS[id].label,
    preset: THEME_PALETTE_PRESETS[id],
  }))

export function compilePersonalPresetInlineStyle(
  preset: PersonalPalettePresetId,
  mode: ThemeMode,
  stylePack: PersonalStylePack,
): Record<string, string> | undefined {
  if (preset === DEFAULT_PERSONAL_PRESET_ID && stylePack === DEFAULT_PERSONAL_STYLE_PACK) {
    return undefined
  }
  const spec = THEME_PALETTE_PRESETS[preset]
  if (preset === DEFAULT_PERSONAL_PRESET_ID && stylePack === "clean-warm") {
    return compilePaletteInlineStyle({ accent: spec.accent }, mode)
  }
  return compilePaletteInlineStyle(
    {
      accent: spec.accent,
      surfaceTint: spec.surfaceTint,
      tintStrength: spec.tintStrength,
    },
    mode,
  )
}

export function getPresetSwatchColors(
  preset: PersonalPalettePresetId,
  mode: ThemeMode,
  stylePack: PersonalStylePack,
): {
  readonly primary: string
  readonly primaryForeground: string
  readonly surfaceBase: string
  readonly surfaceSelected: string
  readonly accent: string
} {
  const spec = THEME_PALETTE_PRESETS[preset]
  const derived = derivePaletteTokens(
    {
      accent: spec.accent,
      surfaceTint: spec.surfaceTint,
      tintStrength: spec.tintStrength,
    },
    mode,
  )
  return {
    primary: derived["--primary"] ?? spec.accent,
    primaryForeground: derived["--primary-foreground"] ?? "#ffffff",
    surfaceBase: stylePack === "clean-warm" && preset === DEFAULT_PERSONAL_PRESET_ID
      ? CLEAN_WARM_STARTUP_BACKGROUND[mode]
      : (derived["--background"] ?? spec.surfaceTint),
    surfaceSelected: derived["--surface-selected"] ?? derived["--accent"] ?? spec.surfaceTint,
    accent: derived["--accent"] ?? spec.surfaceTint,
  }
}

export function buildPersonalAppearanceCache(
  stylePack: PersonalStylePack,
  preset: PersonalPalettePresetId,
): PersonalAppearanceCache | undefined {
  if (stylePack === DEFAULT_PERSONAL_STYLE_PACK && preset === DEFAULT_PERSONAL_PRESET_ID) {
    return undefined
  }
  const lightVars = compilePersonalPresetInlineStyle(preset, "light", stylePack) ?? {}
  const darkVars = compilePersonalPresetInlineStyle(preset, "dark", stylePack) ?? {}
  const defaultLightBg = stylePack === "clean-warm" ? CLEAN_WARM_STARTUP_BACKGROUND.light : "#faf6ee"
  const defaultDarkBg = stylePack === "clean-warm" ? CLEAN_WARM_STARTUP_BACKGROUND.dark : "#000000"
  return {
    bg: {
      light: lightVars["--background"] ?? defaultLightBg,
      dark: darkVars["--background"] ?? defaultDarkBg,
    },
    vars: {
      light: lightVars,
      dark: darkVars,
    },
  }
}

export function updatePersonalAppearance(patch: {
  stylePack?: PersonalStylePack
  preset?: PersonalPalettePresetId
  serverPolicy?: GlobalServerThemePolicy
}): void {
  const current = readPersonalAppearance()
  const stylePack = patch.stylePack ?? current.stylePack
  const preset = patch.preset ?? current.preset
  const serverPolicy = patch.serverPolicy ?? current.serverPolicy
  const cache = buildPersonalAppearanceCache(stylePack, preset)
  const visualChanged = stylePack !== current.stylePack || preset !== current.preset
  writePersonalAppearance(
    cache
      ? { stylePack, preset, serverPolicy, cache }
      : { stylePack, preset, serverPolicy },
    { suppressTransition: visualChanged },
  )
}
