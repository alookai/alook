import type { ThemePackCustomizability } from "./pack-contract"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  THEME_PACK_CHANGE_EVENT,
  THEME_PACK_RUNTIME_META,
  isAppThemeRoute,
  packSupportsMode,
  resolveEffectiveMode,
  type ThemeMode,
  type ThemePackId,
} from "./registry-core"

export {
  DEFAULT_THEME_PACK_ID,
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  THEME_PACK_CHANGE_EVENT,
  isAppThemeRoute,
  packSupportsMode,
  resolveEffectiveMode,
  type ThemeMode,
  type ThemePackId,
}

interface ThemePaletteToken {
  readonly label: string
  readonly variable: string
}

export interface ThemePackSwatchSpec {
  readonly bg: string
  readonly border: string
  readonly shadow?: string
  readonly barBg: string
  readonly barBorder: string
  readonly barJustify?: "start" | "around"
  readonly dots: readonly { readonly color: string; readonly glow?: string }[]
  readonly active: string
  readonly activeShadow?: string
  readonly muted: string
  readonly linePrimary: string
  readonly lineSecondary: string
  readonly cta: string
  readonly ctaBorder?: string
  readonly ctaShadow?: string
  readonly ctaRadius?: string
}

export interface ThemePackDefinition {
  readonly id: ThemePackId
  readonly label: string
  readonly description: string
  readonly supportedModes: readonly ThemeMode[]
  readonly defaultMode: ThemeMode
  readonly startupBackground: Readonly<Record<ThemeMode, string>>
  readonly lightFallbackAccent?: string
  readonly lightFallbackSurfaceTint?: string
  readonly paletteTokens: readonly ThemePaletteToken[]
  readonly swatch: ThemePackSwatchSpec
  readonly customizability: ThemePackCustomizability
}

const STANDARD_PALETTE_TOKENS: readonly ThemePaletteToken[] = [
  { label: "Canvas", variable: "--background" },
  { label: "Surface", variable: "--card" },
  { label: "Recessed", variable: "--muted" },
  { label: "Primary", variable: "--primary" },
  { label: "Secondary", variable: "--secondary" },
  { label: "Accent", variable: "--accent" },
  { label: "Ink", variable: "--foreground" },
  { label: "Muted ink", variable: "--muted-foreground" },
  { label: "Border", variable: "--border" },
  { label: "Destructive", variable: "--destructive" },
] as const

const FULL_CUSTOMIZABILITY: ThemePackCustomizability = {
  accent: true,
  surfaceTint: true,
  radiusScale: true,
  fontPreset: true,
  surfaceTexture: true,
} as const

const tnInk = (alpha: number) => `rgba(42, 35, 28, ${alpha})`

export const THEME_PACKS: readonly ThemePackDefinition[] = [
  {
    ...THEME_PACK_RUNTIME_META.technostalgia,
    label: "Technostalgia",
    description: "Warm beige hardware, CD-player blue, paper grain and tactile keycaps.",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: {
      bg: "#f6f1e6",
      border: `1px solid ${tnInk(0.16)}`,
      barBg: "#efe8d8",
      barBorder: `1px solid ${tnInk(0.1)}`,
      barJustify: "start",
      dots: [{ color: tnInk(0.24) }, { color: tnInk(0.24) }],
      active: tnInk(0.16),
      muted: tnInk(0.1),
      linePrimary: tnInk(0.45),
      lineSecondary: tnInk(0.22),
      cta: tnInk(0.8),
      ctaRadius: "3px",
    },
    customizability: {
      accent: true,
      surfaceTint: true,
      radiusScale: false,
      fontPreset: false,
      surfaceTexture: true,
    },
  },
  {
    ...THEME_PACK_RUNTIME_META.shipmas,
    label: "Shipmas",
    description: "Cozy holiday cabin with fairy lights and snow.",
    lightFallbackAccent: "#c73518",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: {
      bg: "#0f0d09",
      border: "2px solid #120d09",
      shadow: "2px 2px 0 #ff5433",
      barBg: "#15110c",
      barBorder: "1px solid rgba(246, 231, 200, 0.16)",
      barJustify: "around",
      dots: [
        { color: "#f6c453", glow: "0 0 6px #f6c453" },
        { color: "#e84d3d", glow: "0 0 6px #e84d3d" },
        { color: "#5bc7c0", glow: "0 0 6px #5bc7c0" },
        { color: "#fff0c2", glow: "0 0 6px #fff0c2" },
        { color: "#73c99b", glow: "0 0 6px #73c99b" },
      ],
      active: "#f6e7c8",
      activeShadow: "1.5px 1.5px 0 #ff5433",
      muted: "rgba(246, 231, 200, 0.28)",
      linePrimary: "rgba(246, 231, 200, 0.8)",
      lineSecondary: "rgba(111, 194, 176, 0.78)",
      cta: "#f2b84b",
      ctaBorder: "1.5px solid #120d09",
      ctaShadow: "1.5px 1.5px 0 #ff5433",
      ctaRadius: "2px",
    },
    customizability: FULL_CUSTOMIZABILITY,
  },
  {
    ...THEME_PACK_RUNTIME_META["ai-builders"],
    label: "AI Builders",
    description: "Obsidian dark canvas with geometric AI and Singapore Marina Bay backdrops.",
    lightFallbackAccent: "#2563eb",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: {
      bg: "#07090e",
      border: "1px solid rgba(255, 255, 255, 0.16)",
      barBg: "#030508",
      barBorder: "1px solid rgba(255, 255, 255, 0.1)",
      barJustify: "start",
      dots: [
        { color: "#4a9eff", glow: "0 0 6px rgba(74, 158, 255, 0.85)" },
        { color: "#93c5fd" },
        { color: "rgba(255, 255, 255, 0.26)" },
      ],
      active: "rgba(74, 158, 255, 0.26)",
      activeShadow: "inset 2px 0 0 #4a9eff",
      muted: "rgba(255, 255, 255, 0.16)",
      linePrimary: "rgba(245, 247, 250, 0.85)",
      lineSecondary: "rgba(147, 197, 253, 0.78)",
      cta: "#ffffff",
      ctaRadius: "4px",
    },
    customizability: FULL_CUSTOMIZABILITY,
  },
] as const

const THEME_PACK_BY_ID: ReadonlyMap<string, ThemePackDefinition> = new Map(
  THEME_PACKS.map((pack) => [pack.id, pack]),
)

export function isThemePackId(value: string | null | undefined): value is ThemePackId {
  return typeof value === "string" && THEME_PACK_BY_ID.has(value)
}

export function resolveThemePackId(value: string | null | undefined): ThemePackId {
  if (!value || value === "default") return DEFAULT_THEME_PACK_ID
  return isThemePackId(value) ? value : DEFAULT_THEME_PACK_ID
}

export function getThemePack(id: string | null | undefined): ThemePackDefinition {
  return THEME_PACK_BY_ID.get(resolveThemePackId(id)) ?? THEME_PACKS[0]!
}
