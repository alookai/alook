import type { ThemePackCustomizability } from "./pack-contract"

export const THEME_PACK_ATTR = "data-alook-theme"
export const THEME_MODE_ATTR = "data-color-mode"
export const THEME_PACK_CHANGE_EVENT = "alook:theme-pack-change"

export type ThemeMode = "light" | "dark"
export type ThemePreference = ThemeMode | "system"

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

export type ThemePackId = "technostalgia" | "shipmas" | "ai-builders"

export const DEFAULT_THEME_PACK_ID: ThemePackId = "technostalgia"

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
    id: "technostalgia",
    label: "Technostalgia",
    description: "Warm beige hardware, CD-player blue, paper grain and tactile keycaps.",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#faf6ee",
      dark: "#000000",
    },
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
    id: "shipmas",
    label: "Shipmas",
    description: "Cozy holiday cabin with fairy lights and snow.",
    supportedModes: ["dark"],
    defaultMode: "dark",
    startupBackground: {
      light: "#0f0d09",
      dark: "#0f0d09",
    },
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
    id: "ai-builders",
    label: "AI Builders",
    description: "Obsidian dark canvas with geometric AI and Singapore Marina Bay backdrops.",
    supportedModes: ["dark"],
    defaultMode: "dark",
    startupBackground: {
      light: "#05070b",
      dark: "#05070b",
    },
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

export function packSupportsMode(pack: ThemePackDefinition, mode: ThemeMode): boolean {
  return pack.supportedModes.includes(mode)
}

export function resolveEffectiveMode(
  pack: ThemePackDefinition,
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

const INLINE_SCRIPT_ESCAPES: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "/": "\\u002f",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
}

export function serializeInlineScriptValue(value: unknown): string {
  return JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, (ch) => INLINE_SCRIPT_ESCAPES[ch] ?? ch)
}

function buildThemePackBootstrapScript(): string {
  const packMeta = Object.fromEntries(
    THEME_PACKS.map((pack) => [
      pack.id,
      {
        modes: pack.supportedModes,
        bg: pack.startupBackground,
      },
    ]),
  )
  return `(function(){try{var p=location.pathname||"";var isDemo=p==="/demo"||p.indexOf("/demo/")===0||p==="/c/demo"||p.indexOf("/c/demo/")===0;var isCommunity=!isDemo&&(p==="/c"||p.indexOf("/c/")===0);var isBrand=p==="/brand-visual"||p.indexOf("/brand-visual/")===0;var isLanding=p==="/"||p==="/pricing"||p==="/contact"||p==="/download"||p==="/agents"||p.indexOf("/agents/")===0||p.indexOf("/compare/")===0||p==="/compare";var packs=${serializeInlineScriptValue(packMeta)};var hasOwn=Object.prototype.hasOwnProperty;var def=${serializeInlineScriptValue(DEFAULT_THEME_PACK_ID)};var id=def;if(isDemo||isBrand){var q=new URLSearchParams(location.search).get("theme");if(q==="default"){id=def}else if(q&&hasOwn.call(packs,q)){id=q}}var root=document.documentElement;root.setAttribute(${serializeInlineScriptValue(THEME_PACK_ATTR)},id);if(isCommunity)root.setAttribute("data-community-shell-active","true");if(isDemo)root.setAttribute("data-preview-root","true");if(isLanding)root.setAttribute("data-landing-page","true");var spec=hasOwn.call(packs,id)?packs[id]:packs[def];var modeForced=!!(spec&&spec.modes.length===1&&spec.modes[0]==="dark");if(modeForced){root.classList.add("dark");root.classList.remove("light");root.setAttribute(${serializeInlineScriptValue(THEME_MODE_ATTR)},"dark");root.setAttribute("data-tn-mode","dark");root.style.colorScheme="dark"}var storedTheme=null;try{storedTheme=localStorage.getItem("theme")}catch(e){}var prefersDark=false;try{prefersDark=!!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches)}catch(e){}var isDark=modeForced||root.classList.contains("dark")||storedTheme==="dark"||(storedTheme!=="light"&&prefersDark);root.style.colorScheme=isDark?"dark":"light";if(spec&&spec.bg){var startupBg=isDark?spec.bg.dark:spec.bg.light;root.style.setProperty("--app-startup-background",startupBg);root.style.backgroundColor=startupBg;var metas=document.querySelectorAll('meta[name="theme-color"]');for(var i=0;i<metas.length;i++){metas[i].remove()}var meta=document.createElement("meta");meta.name="theme-color";meta.content=startupBg;(document.head||root).appendChild(meta)}}catch(e){}})();`
}

export const themePackBootstrapScript = buildThemePackBootstrapScript()
