import type { CSSProperties } from "react"
import type { ServerThemeTokenOverrides } from "@alook/shared"
import { getThemePack, type ThemeMode, type ThemePackId } from "./registry"
import { getLoadedThemePackBodyClass, isThemePackLoaded } from "./pack-registry-runtime"

export const THEME_SCOPE_MODE_ATTR = "data-theme-mode"
export const THEME_PORTAL_HOST_ATTR = "data-theme-portal-host"

export interface ThemePackCustomizability {
  readonly accent: boolean
  readonly surfaceTint: boolean
  readonly radiusScale: boolean
  readonly fontPreset: boolean
  readonly surfaceTexture: boolean
}

export interface ResolvedThemeScope {
  readonly scopeId: string
  readonly packId: ThemePackId
  readonly mode: ThemeMode
  readonly className: string
  readonly inlineStyle?: Readonly<Record<string, string>>
  readonly revisionKey: string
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

export function compileServerThemeTokenOverrides(
  overrides: ServerThemeTokenOverrides | undefined,
  mode: ThemeMode,
): Record<string, string> | undefined {
  if (!overrides) return undefined
  const vars: Record<string, string> = {}
  if (overrides.accent) {
    vars["--primary"] = overrides.accent
    vars["--ring"] = overrides.accent
    vars["--link"] = overrides.accent
    vars["--accent"] = mode === "dark"
      ? `color-mix(in oklab, ${overrides.accent} 20%, transparent)`
      : `color-mix(in oklab, ${overrides.accent} 14%, transparent)`
    vars["--sidebar-accent"] = vars["--accent"]
    vars["--surface-selected"] = vars["--accent"]
  }
  if (overrides.surfaceTint) {
    const baseBg = mode === "dark" ? "#0f1114" : "#ffffff"
    const baseSidebar = mode === "dark" ? "#15181c" : "#f6f5f2"
    vars["--background"] = `color-mix(in oklab, ${overrides.surfaceTint} 6%, ${baseBg})`
    vars["--sidebar"] = `color-mix(in oklab, ${overrides.surfaceTint} 10%, ${baseSidebar})`
    vars["--surface-base"] = vars["--sidebar"]
    vars["--surface-raised"] = vars["--background"]
  }
  if (overrides.radiusScale) {
    vars["--radius"] = RADIUS_SCALE_VALUES[overrides.radiusScale]
  }
  if (overrides.fontPreset) {
    vars["--font-sans"] = FONT_PRESET_VALUES[overrides.fontPreset]
  }
  return Object.keys(vars).length > 0 ? vars : undefined
}

export function createThemeScope({
  scopeId,
  packId,
  mode,
  inlineStyle,
}: {
  scopeId: string
  packId: ThemePackId
  mode: ThemeMode
  inlineStyle?: Readonly<Record<string, string>>
}): ResolvedThemeScope {
  const loaded = isThemePackLoaded(packId)
  const className = getLoadedThemePackBodyClass(packId)
  const effectiveInlineStyle = loaded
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
  return {
    scopeId,
    packId,
    mode,
    className,
    inlineStyle: effectiveInlineStyle,
    revisionKey: `${scopeId}:${packId}:${mode}:${loaded ? "ready" : "loading"}:${styleSignature}`,
  }
}

export function getThemeScopeDomProps(scope: ResolvedThemeScope): {
  className: string
  style?: CSSProperties
  "data-alook-theme": ThemePackId
  "data-theme-mode": ThemeMode
  "data-color-mode": ThemeMode
  "data-tn-mode": ThemeMode
} {
  return {
    className: scope.className,
    style: scope.inlineStyle ? (scope.inlineStyle as CSSProperties) : undefined,
    "data-alook-theme": scope.packId,
    "data-theme-mode": scope.mode,
    "data-color-mode": scope.mode,
    "data-tn-mode": scope.mode,
  }
}
