import type { CSSProperties } from "react"
import {
  IMMUTABLE_THEME_TOKENS,
  derivePaletteTokens,
  resolveServerThemePaletteInput,
  type DerivePaletteInput,
  type ServerThemeConfig,
  type ServerThemeSurfaceConfig,
  type ServerThemeTokenOverrides,
} from "@alook/shared/server-theme"
import type { PartnerThemeCatalogEntry } from "@alook/shared/partner-theme-pack"
import {
  DEFAULT_THEME_PACK_ID,
  getThemePack,
  isThemePackId,
  type ThemeMode,
  type ThemePackId,
} from "./registry"
import {
  DEFAULT_PERSONAL_PRESET_ID,
  DEFAULT_PERSONAL_STYLE_PACK,
  PERSONAL_PRESET_ATTR,
  PERSONAL_STYLE_ATTR,
  THEME_PORTAL_HOST_ATTR,
  type PersonalPalettePresetId,
  type PersonalStylePack,
} from "./registry-core"
import {
  getDynamicPartnerThemePack,
  getLoadedThemePackBodyClass,
  isThemePackLoaded,
} from "./pack-registry-runtime"

export type AnyThemePackId = ThemePackId | (string & {})

export const THEME_SCOPE_MODE_ATTR = "data-theme-mode"
export { THEME_PORTAL_HOST_ATTR }

const IMMUTABLE_THEME_TOKEN_SET: ReadonlySet<string> = new Set(IMMUTABLE_THEME_TOKENS)
const SURFACE_ONLY_PALETTE_TOKENS: ReadonlySet<string> = new Set([
  "--background",
  "--sidebar",
  "--card",
  "--popover",
  "--secondary",
  "--muted",
  "--border",
  "--input",
  "--app-frame",
  "--settings-frame",
  "--surface-base",
  "--surface-raised",
  "--surface-recessed",
  "--tn-paper",
  "--tn-paper-raised",
  "--tn-body",
  "--tn-body-top",
  "--tn-plastic",
  "--tn-plastic-top",
  "--tn-plastic-side",
  "--tn-recessed-background",
  "--tn-line",
  "--tn-hair",
  "--foreground",
  "--muted-foreground",
])

export interface ThemePackCustomizability {
  readonly accent: boolean
  readonly surfaceTint: boolean
  readonly radiusScale: boolean
  readonly fontPreset: boolean
  readonly surfaceTexture: boolean
}

export interface ResolvedThemeScope {
  readonly scopeId: string
  readonly packId: AnyThemePackId
  readonly mode: ThemeMode
  readonly stylePack?: PersonalStylePack
  readonly preset?: PersonalPalettePresetId
  readonly className: string
  readonly inlineStyle?: Readonly<Record<string, string>>
  readonly revisionKey: string
  readonly degradedToAccentOnly?: boolean
  readonly sourcePackId?: AnyThemePackId
}

const RADIUS_SCALE_VALUES = {
  sharp: "0.375rem",
  default: "0.625rem",
  round: "0.9375rem",
} as const

const FONT_PRESET_VALUES = {
  default: "var(--font-dm-sans)",
  serif: "var(--font-literata), Georgia, serif",
  mono: "var(--font-dm-mono), ui-monospace, monospace",
} as const

function applySurfaceOverrides(
  vars: Record<string, string>,
  surface: ServerThemeSurfaceConfig | undefined,
): void {
  if (!surface) return
  if (surface.radiusScale) {
    vars["--radius"] = RADIUS_SCALE_VALUES[surface.radiusScale]
  }
  if (surface.fontPreset) {
    vars["--font-sans"] = FONT_PRESET_VALUES[surface.fontPreset]
  }
  if (surface.texture === "none") {
    vars["--tn-grain"] = "none"
    vars["--tn-paper-grid-image"] = "none"
  } else if (surface.texture === "paper") {
    vars["--tn-paper-grid-image"] = "var(--tn-grain)"
  }
}

function stripImmutableTokens(vars: Record<string, string>): Record<string, string> | undefined {
  for (const key of Object.keys(vars)) {
    if (IMMUTABLE_THEME_TOKEN_SET.has(key)) {
      delete vars[key]
    }
  }
  return Object.keys(vars).length > 0 ? vars : undefined
}

export function compilePaletteInlineStyle(
  input: DerivePaletteInput,
  mode: ThemeMode,
  surface?: ServerThemeSurfaceConfig,
): Record<string, string> | undefined {
  const derived = derivePaletteTokens(input, mode)
  const includeSurfaceTokens = Boolean(input.surfaceTint)
  const vars: Record<string, string> = {}
  for (const [key, value] of Object.entries(derived)) {
    if (IMMUTABLE_THEME_TOKEN_SET.has(key)) continue
    if (!includeSurfaceTokens && SURFACE_ONLY_PALETTE_TOKENS.has(key)) continue
    vars[key] = value
  }
  applySurfaceOverrides(vars, surface)
  return stripImmutableTokens(vars)
}

export function compileServerThemeTokenOverrides(
  overrides: ServerThemeTokenOverrides | undefined,
  mode: ThemeMode,
): Record<string, string> | undefined {
  if (!overrides) return undefined
  const surface: ServerThemeSurfaceConfig = {
    ...(overrides.radiusScale ? { radiusScale: overrides.radiusScale } : {}),
    ...(overrides.fontPreset ? { fontPreset: overrides.fontPreset } : {}),
    ...(overrides.surfaceTexture ? { texture: overrides.surfaceTexture } : {}),
  }
  if (overrides.accent) {
    return compilePaletteInlineStyle(
      {
        accent: overrides.accent,
        ...(overrides.surfaceTint !== undefined ? { surfaceTint: overrides.surfaceTint } : {}),
      },
      mode,
      surface,
    )
  }
  const vars: Record<string, string> = {}
  if (overrides.surfaceTint) {
    const baseBg = mode === "dark" ? "#0f1114" : "#ffffff"
    const baseSidebar = mode === "dark" ? "#15181c" : "#f6f5f2"
    vars["--background"] = `color-mix(in oklab, ${overrides.surfaceTint} 6%, ${baseBg})`
    vars["--sidebar"] = `color-mix(in oklab, ${overrides.surfaceTint} 10%, ${baseSidebar})`
    vars["--surface-base"] = vars["--sidebar"]
    vars["--surface-raised"] = vars["--background"]
  }
  applySurfaceOverrides(vars, surface)
  return stripImmutableTokens(vars)
}

export function compileServerThemeConfig(
  config: ServerThemeConfig | null | undefined,
  mode: ThemeMode,
): Record<string, string> | undefined {
  if (!config) return undefined
  const legacyOverrides = mode === "dark" ? config.tokens?.dark : config.tokens?.light
  const mergedSurface: ServerThemeSurfaceConfig = {
    ...(legacyOverrides?.radiusScale ? { radiusScale: legacyOverrides.radiusScale } : {}),
    ...(legacyOverrides?.fontPreset ? { fontPreset: legacyOverrides.fontPreset } : {}),
    ...(legacyOverrides?.surfaceTexture ? { texture: legacyOverrides.surfaceTexture } : {}),
    ...(config.surface?.radiusScale ? { radiusScale: config.surface.radiusScale } : {}),
    ...(config.surface?.fontPreset ? { fontPreset: config.surface.fontPreset } : {}),
    ...(config.surface?.texture ? { texture: config.surface.texture } : {}),
  }
  const paletteInput = resolveServerThemePaletteInput(config, mode)
  if (paletteInput) {
    return compilePaletteInlineStyle(paletteInput, mode, mergedSurface)
  }
  return compileServerThemeTokenOverrides(
    {
      ...legacyOverrides,
      ...(mergedSurface.radiusScale ? { radiusScale: mergedSurface.radiusScale } : {}),
      ...(mergedSurface.fontPreset ? { fontPreset: mergedSurface.fontPreset } : {}),
      ...(mergedSurface.texture ? { surfaceTexture: mergedSurface.texture } : {}),
    },
    mode,
  )
}

function compileDynamicPartnerInlineStyle(
  entry: PartnerThemeCatalogEntry,
  mode: ThemeMode,
): Record<string, string> | undefined {
  const rawTokens = mode === "dark" ? entry.config.tokens.dark : entry.config.tokens.light
  const vars: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawTokens)) {
    if (
      !key.startsWith("--")
      || IMMUTABLE_THEME_TOKEN_SET.has(key)
      || typeof value !== "string"
    ) {
      continue
    }
    vars[key] = value
  }
  return Object.keys(vars).length > 0 ? vars : undefined
}

export function createThemeScope({
  scopeId,
  packId,
  mode,
  stylePack = DEFAULT_PERSONAL_STYLE_PACK,
  preset = DEFAULT_PERSONAL_PRESET_ID,
  inlineStyle,
  degradedToAccentOnly,
  sourcePackId,
}: {
  scopeId: string
  packId: AnyThemePackId
  mode: ThemeMode
  stylePack?: PersonalStylePack
  preset?: PersonalPalettePresetId
  inlineStyle?: Readonly<Record<string, string>>
  degradedToAccentOnly?: boolean
  sourcePackId?: AnyThemePackId
}): ResolvedThemeScope {
  const isBuiltin = isThemePackId(packId)
  const dynamicEntry = isBuiltin ? null : getDynamicPartnerThemePack(packId)
  const loaded = isBuiltin ? isThemePackLoaded(packId) : Boolean(dynamicEntry)
  const effectiveStylePack: PersonalStylePack =
    packId === DEFAULT_THEME_PACK_ID ? stylePack : DEFAULT_PERSONAL_STYLE_PACK
  const className = !isBuiltin
    ? ""
    : packId === DEFAULT_THEME_PACK_ID && effectiveStylePack === "clean-warm"
      ? ""
      : getLoadedThemePackBodyClass(packId)
  const dynamicInlineStyle = dynamicEntry
    ? compileDynamicPartnerInlineStyle(dynamicEntry, mode)
    : undefined
  const effectiveInlineStyle = dynamicInlineStyle
    ? (inlineStyle ? { ...dynamicInlineStyle, ...inlineStyle } : dynamicInlineStyle)
    : loaded
      ? inlineStyle
      : {
        "--background": getThemePack(packId).startupBackground[mode],
        "--sidebar": getThemePack(packId).startupBackground[mode],
        ...inlineStyle,
      }
  const styleSignature = effectiveInlineStyle
    ? Object.entries(effectiveInlineStyle)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(";")
    : ""
  const degradedSuffix = degradedToAccentOnly ? `:degraded:${sourcePackId ?? ""}` : ""
  const loadState = loaded ? "ready" : "loading"
  const revPrefix = `${scopeId}:${packId}:${mode}:${effectiveStylePack}:${preset}`
  return {
    scopeId,
    packId,
    mode,
    stylePack: effectiveStylePack,
    preset,
    className,
    inlineStyle: effectiveInlineStyle,
    revisionKey: `${revPrefix}:${loadState}${degradedSuffix}:${styleSignature}`,
    ...(degradedToAccentOnly !== undefined ? { degradedToAccentOnly } : {}),
    ...(sourcePackId !== undefined ? { sourcePackId } : {}),
  }
}

export function getThemeScopeDomProps(scope: ResolvedThemeScope): {
  className: string
  style?: CSSProperties
  "data-alook-theme": AnyThemePackId
  "data-alook-style": PersonalStylePack
  "data-alook-preset": PersonalPalettePresetId
  "data-theme-mode": ThemeMode
  "data-color-mode": ThemeMode
  "data-tn-mode": ThemeMode
} {
  return {
    className: scope.className,
    style: scope.inlineStyle ? (scope.inlineStyle as CSSProperties) : undefined,
    "data-alook-theme": scope.packId,
    [PERSONAL_STYLE_ATTR]: scope.stylePack ?? DEFAULT_PERSONAL_STYLE_PACK,
    [PERSONAL_PRESET_ATTR]: scope.preset ?? DEFAULT_PERSONAL_PRESET_ID,
    "data-theme-mode": scope.mode,
    "data-color-mode": scope.mode,
    "data-tn-mode": scope.mode,
  }
}
