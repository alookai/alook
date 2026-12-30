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

type ThemePackCategory = "default" | "seasonal" | "partner"

export interface ThemePackDefinition {
  readonly id: ThemePackId
  readonly category: ThemePackCategory
  readonly label: string
  readonly description: string
  readonly supportedModes: readonly ThemeMode[]
  readonly defaultMode: ThemeMode
  readonly startupBackground: Readonly<Record<ThemeMode, string>>
  readonly lightFallbackAccent?: string
  readonly lightFallbackSurfaceTint?: string
  readonly paletteTokens: readonly ThemePaletteToken[]
  readonly swatch: ThemePackSwatchSpec
  readonly darkSwatch: ThemePackSwatchSpec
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
const tnDarkInk = (alpha: number) => `rgba(255, 255, 255, ${alpha})`
const abLightInk = (alpha: number) => `rgba(15, 23, 42, ${alpha})`

function makePackSwatch(spec: {
  bg: string
  barBg: string
  inkRgb: string
  accent: string
  secondaryDot: string
  cta: string
  ctaRadius: string
  dark?: boolean
}): ThemePackSwatchSpec {
  const ink = (alpha: number) => `rgba(${spec.inkRgb}, ${alpha})`
  return {
    bg: spec.bg,
    border: `1px solid ${ink(spec.dark ? 0.16 : 0.14)}`,
    barBg: spec.barBg,
    barBorder: `1px solid ${ink(0.1)}`,
    barJustify: "start",
    dots: [{ color: spec.accent }, { color: spec.secondaryDot }],
    active: spec.accent,
    muted: ink(spec.dark ? 0.18 : 0.14),
    linePrimary: ink(spec.dark ? 0.72 : 0.56),
    lineSecondary: ink(0.28),
    cta: spec.cta,
    ctaRadius: spec.ctaRadius,
  }
}

export const THEME_PACKS: readonly ThemePackDefinition[] = [
  {
    ...THEME_PACK_RUNTIME_META.technostalgia,
    category: "default",
    label: "Technostalgia",
    description: "Warm beige hardware, CD-player blue, paper grain and tactile keycaps.",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: {
      bg: "#f6f1e6",
      border: `1px solid ${tnInk(0.16)}`,
      barBg: "#efe8d8",
      barBorder: `1px solid ${tnInk(0.1)}`,
      barJustify: "start",
      dots: [{ color: "#3d67a8" }, { color: tnInk(0.24) }],
      active: "#3d67a8",
      muted: tnInk(0.12),
      linePrimary: tnInk(0.45),
      lineSecondary: tnInk(0.22),
      cta: "#3d67a8",
      ctaRadius: "3px",
    },
    darkSwatch: {
      bg: "#0f0f10",
      border: `1px solid ${tnDarkInk(0.14)}`,
      barBg: "#171719",
      barBorder: `1px solid ${tnDarkInk(0.1)}`,
      barJustify: "start",
      dots: [{ color: "#5b7cff" }, { color: tnDarkInk(0.22) }],
      active: "#5b7cff",
      muted: tnDarkInk(0.16),
      linePrimary: tnDarkInk(0.54),
      lineSecondary: tnDarkInk(0.24),
      cta: "#5b7cff",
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
    ...THEME_PACK_RUNTIME_META.studio,
    category: "default",
    label: "Studio",
    description: "Crisp neutral paper and graphite surfaces with quiet focus.",
    lightFallbackAccent: "#27272a",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: makePackSwatch({
      bg: "#f9f9f8",
      barBg: "#f1f1ef",
      inkRgb: "24, 24, 27",
      accent: "#27272a",
      secondaryDot: "rgba(24, 24, 27, 0.24)",
      cta: "#27272a",
      ctaRadius: "3px",
    }),
    darkSwatch: makePackSwatch({
      bg: "#111113",
      barBg: "#18181b",
      inkRgb: "244, 244, 245",
      accent: "#e4e4e7",
      secondaryDot: "rgba(244, 244, 245, 0.28)",
      cta: "#e4e4e7",
      ctaRadius: "3px",
      dark: true,
    }),
    customizability: FULL_CUSTOMIZABILITY,
  },
  {
    ...THEME_PACK_RUNTIME_META.forest,
    category: "default",
    label: "Forest",
    description: "Calm sage paper and deep pine canopy.",
    lightFallbackAccent: "#245a38",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: makePackSwatch({
      bg: "#f5f8f5",
      barBg: "#e8f0e9",
      inkRgb: "19, 36, 25",
      accent: "#245a38",
      secondaryDot: "#63c085",
      cta: "#245a38",
      ctaRadius: "4px",
    }),
    darkSwatch: makePackSwatch({
      bg: "#0c130f",
      barBg: "#111c15",
      inkRgb: "235, 243, 237",
      accent: "#63c085",
      secondaryDot: "#2f7d4d",
      cta: "#63c085",
      ctaRadius: "4px",
      dark: true,
    }),
    customizability: FULL_CUSTOMIZABILITY,
  },
  {
    ...THEME_PACK_RUNTIME_META.terminal,
    category: "default",
    label: "Terminal",
    description: "Warm parchment and obsidian console with amber accents.",
    lightFallbackAccent: "#9a5b0c",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: makePackSwatch({
      bg: "#faf6ee",
      barBg: "#f1eadc",
      inkRgb: "30, 26, 20",
      accent: "#9a5b0c",
      secondaryDot: "#d99229",
      cta: "#9a5b0c",
      ctaRadius: "2px",
    }),
    darkSwatch: makePackSwatch({
      bg: "#0b0c0e",
      barBg: "#111317",
      inkRgb: "237, 234, 226",
      accent: "#f0a830",
      secondaryDot: "#a66d14",
      cta: "#f0a830",
      ctaRadius: "2px",
      dark: true,
    }),
    customizability: FULL_CUSTOMIZABILITY,
  },
  {
    ...THEME_PACK_RUNTIME_META.nordic,
    category: "default",
    label: "Nordic",
    description: "Glacier daylight and deep fjord blue slate.",
    lightFallbackAccent: "#255a85",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: makePackSwatch({
      bg: "#f5f8fb",
      barBg: "#e9f0f7",
      inkRgb: "18, 30, 43",
      accent: "#255a85",
      secondaryDot: "#6cb2e6",
      cta: "#255a85",
      ctaRadius: "3px",
    }),
    darkSwatch: makePackSwatch({
      bg: "#0c1219",
      barBg: "#111a24",
      inkRgb: "236, 242, 248",
      accent: "#6cb2e6",
      secondaryDot: "#316e9e",
      cta: "#6cb2e6",
      ctaRadius: "3px",
      dark: true,
    }),
    customizability: FULL_CUSTOMIZABILITY,
  },
  {
    ...THEME_PACK_RUNTIME_META.terracotta,
    category: "default",
    label: "Terracotta",
    description: "Sun-baked sand and rich espresso with clay highlights.",
    lightFallbackAccent: "#a64a2b",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: makePackSwatch({
      bg: "#faf5f0",
      barBg: "#f2e8df",
      inkRgb: "36, 25, 20",
      accent: "#a64a2b",
      secondaryDot: "#e58562",
      cta: "#a64a2b",
      ctaRadius: "4px",
    }),
    darkSwatch: makePackSwatch({
      bg: "#130e0c",
      barBg: "#1d1512",
      inkRgb: "245, 236, 230",
      accent: "#e58562",
      secondaryDot: "#9c4629",
      cta: "#e58562",
      ctaRadius: "4px",
      dark: true,
    }),
    customizability: FULL_CUSTOMIZABILITY,
  },
  {
    ...THEME_PACK_RUNTIME_META["festive-lights"],
    category: "seasonal",
    label: "Festive Lights",
    description: "Cozy holiday cabin with fairy lights and snow.",
    lightFallbackAccent: "#c73518",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: {
      bg: "#fbf4e6",
      border: "2px solid #1c140e",
      shadow: "2px 2px 0 #d93b1f",
      barBg: "#f3e8d2",
      barBorder: "1px solid rgba(28, 20, 14, 0.18)",
      barJustify: "around",
      dots: [
        { color: "#e59a10" },
        { color: "#d93829" },
        { color: "#118a78" },
        { color: "#f5b82e" },
        { color: "#1e824c" },
      ],
      active: "#fff8e7",
      activeShadow: "1.5px 1.5px 0 #d93b1f",
      muted: "rgba(28, 20, 14, 0.22)",
      linePrimary: "rgba(28, 20, 14, 0.78)",
      lineSecondary: "rgba(15, 110, 92, 0.78)",
      cta: "#eab034",
      ctaBorder: "1.5px solid #1c140e",
      ctaShadow: "1.5px 1.5px 0 #d93b1f",
      ctaRadius: "2px",
    },
    darkSwatch: {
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
    category: "partner",
    label: "AI Builders",
    description: "Architectural canvas with geometric AI and Singapore Marina Bay backdrops.",
    lightFallbackAccent: "#2563eb",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: {
      bg: "#f7faff",
      border: `1px solid ${abLightInk(0.14)}`,
      barBg: "#eef3fb",
      barBorder: `1px solid ${abLightInk(0.09)}`,
      barJustify: "start",
      dots: [
        { color: "#2563eb" },
        { color: "#60a5fa" },
        { color: abLightInk(0.2) },
      ],
      active: "rgba(37, 99, 235, 0.16)",
      activeShadow: "inset 2px 0 0 #2563eb",
      muted: abLightInk(0.16),
      linePrimary: "rgba(12, 20, 36, 0.82)",
      lineSecondary: "rgba(29, 78, 216, 0.7)",
      cta: "#132238",
      ctaRadius: "4px",
    },
    darkSwatch: {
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
  {
    ...THEME_PACK_RUNTIME_META["ai-agents-berlin"],
    category: "partner",
    label: "AI Agents Berlin",
    description: "Berlin Bauhaus exhibition poster palette with kinetic diagonal spectrum.",
    lightFallbackAccent: "#2d2de6",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: {
      bg: "#f4f3ef",
      border: "1px solid rgba(11, 15, 42, 0.16)",
      barBg: "#eae8e2",
      barBorder: "1px solid rgba(11, 15, 42, 0.12)",
      barJustify: "start",
      dots: [
        { color: "#0000ff" },
        { color: "#7c01fc" },
        { color: "#fa07ff" },
        { color: "#57a8f5" },
        { color: "#24fffc" },
      ],
      active: "rgba(45, 45, 230, 0.14)",
      activeShadow: "inset 2.5px 0 0 #a80fb3",
      muted: "rgba(11, 15, 42, 0.18)",
      linePrimary: "rgba(11, 15, 42, 0.84)",
      lineSecondary: "rgba(45, 45, 230, 0.72)",
      cta: "#2d2de6",
      ctaRadius: "2px",
    },
    darkSwatch: {
      bg: "#090b12",
      border: "1px solid rgba(244, 245, 251, 0.16)",
      barBg: "#101322",
      barBorder: "1px solid rgba(244, 245, 251, 0.12)",
      barJustify: "start",
      dots: [
        { color: "#5b6bff", glow: "0 0 5px rgba(91, 107, 255, 0.8)" },
        { color: "#9b4dff", glow: "0 0 5px rgba(155, 77, 255, 0.75)" },
        { color: "#fa07ff", glow: "0 0 5px rgba(250, 7, 255, 0.75)" },
        { color: "#57a8f5" },
        { color: "#24fffc", glow: "0 0 5px rgba(36, 255, 252, 0.75)" },
      ],
      active: "rgba(99, 114, 255, 0.24)",
      activeShadow: "inset 2.5px 0 0 #e122fe",
      muted: "rgba(244, 245, 251, 0.2)",
      linePrimary: "rgba(244, 245, 251, 0.86)",
      lineSecondary: "rgba(123, 140, 255, 0.82)",
      cta: "#6372ff",
      ctaRadius: "2px",
    },
    customizability: FULL_CUSTOMIZABILITY,
  },
  {
    ...THEME_PACK_RUNTIME_META["sf-build-night"],
    category: "partner",
    label: "SF Build Night",
    description: "Runware modular GPU studio and brutalist Founder Social Club aesthetic.",
    lightFallbackAccent: "#1d7430",
    paletteTokens: STANDARD_PALETTE_TOKENS,
    swatch: {
      bg: "#f5f6f1",
      border: "1.5px solid rgba(20, 21, 18, 0.28)",
      barBg: "#ebede5",
      barBorder: "1px solid rgba(20, 21, 18, 0.14)",
      barJustify: "start",
      dots: [
        { color: "#1d7430" },
        { color: "#8be07a" },
        { color: "#141512" },
      ],
      active: "rgba(29, 116, 48, 0.14)",
      activeShadow: "inset 2.5px 0 0 #1d7430",
      muted: "rgba(20, 21, 18, 0.2)",
      linePrimary: "rgba(20, 21, 18, 0.86)",
      lineSecondary: "rgba(29, 116, 48, 0.76)",
      cta: "#1d7430",
      ctaBorder: "1px solid #141512",
      ctaRadius: "2px",
    },
    darkSwatch: {
      bg: "#0e0f0f",
      border: "1.5px solid rgba(175, 255, 159, 0.28)",
      barBg: "#151716",
      barBorder: "1px solid rgba(243, 245, 240, 0.12)",
      barJustify: "start",
      dots: [
        { color: "#afff9f", glow: "0 0 6px rgba(175, 255, 159, 0.85)" },
        { color: "#5ec454" },
        { color: "rgba(243, 245, 240, 0.34)" },
      ],
      active: "rgba(175, 255, 159, 0.18)",
      activeShadow: "inset 2.5px 0 0 #afff9f",
      muted: "rgba(243, 245, 240, 0.2)",
      linePrimary: "rgba(243, 245, 240, 0.88)",
      lineSecondary: "rgba(175, 255, 159, 0.82)",
      cta: "#afff9f",
      ctaBorder: "1px solid #111311",
      ctaRadius: "2px",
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
