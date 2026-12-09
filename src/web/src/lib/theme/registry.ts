import type { ThemePackCustomizability } from "./pack-contract"

export const THEME_PACK_STORAGE_KEY = "alook-theme-pack"
export const THEME_PACK_ATTR = "data-alook-theme"
export const THEME_MODE_ATTR = "data-color-mode"
export const THEME_PACK_CHANGE_EVENT = "alook:theme-pack-change"

export type ThemeMode = "light" | "dark"
export type ThemePreference = ThemeMode | "system"

interface ThemePaletteToken {
  readonly label: string
  readonly variable: string
}

export interface ThemePackDefinition {
  readonly id: ThemePackId
  readonly label: string
  readonly description: string
  readonly supportedModes: readonly ThemeMode[]
  readonly defaultMode: ThemeMode
  readonly startupBackground: Readonly<Record<ThemeMode, string>>
  readonly paletteTokens: readonly ThemePaletteToken[]
  readonly customizability: ThemePackCustomizability
}

export type ThemePackId = "technostalgia" | "shipmas"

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
    description: "Warm late-night broadcast studio aesthetic inspired by merryshipmas.com: obsidian walnut, cream ink, seafoam teal, vermilion & brushed gold.",
    supportedModes: ["dark"],
    defaultMode: "dark",
    startupBackground: {
      light: "#0f0d09",
      dark: "#0f0d09",
    },
    paletteTokens: STANDARD_PALETTE_TOKENS,
    customizability: {
      accent: true,
      surfaceTint: true,
      radiusScale: true,
      fontPreset: true,
      surfaceTexture: true,
    },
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
  return `(function(){try{var p=location.pathname||"";var isCommunity=p==="/c"||p.indexOf("/c/")===0;var isDemo=p==="/demo"||p.indexOf("/demo/")===0;var isApp=isCommunity||isDemo||p==="/brand-visual"||p.indexOf("/brand-visual/")===0;var isLanding=p==="/"||p==="/pricing"||p==="/contact"||p==="/download"||p==="/agents"||p.indexOf("/agents/")===0||p==="/compare"||p.indexOf("/compare/")===0;var packs=${JSON.stringify(packMeta)};var def=${JSON.stringify(DEFAULT_THEME_PACK_ID)};var id=def;if(isApp){var q=new URLSearchParams(location.search).get("theme");if(q==="default"){id=def}else if(q&&packs[q]){id=q}else{var stored=localStorage.getItem(${JSON.stringify(THEME_PACK_STORAGE_KEY)});if(stored&&packs[stored])id=stored}}var root=document.documentElement;root.setAttribute(${JSON.stringify(THEME_PACK_ATTR)},id);if(isCommunity)root.setAttribute("data-community-shell-active","true");if(isDemo)root.setAttribute("data-preview-root","true");if(isLanding)root.setAttribute("data-landing-page","true");var spec=packs[id]||packs[def];var modeForced=!!(spec&&spec.modes.length===1&&spec.modes[0]==="dark");if(modeForced){root.classList.add("dark");root.classList.remove("light");root.setAttribute(${JSON.stringify(THEME_MODE_ATTR)},"dark");root.setAttribute("data-tn-mode","dark");root.style.colorScheme="dark"}var storedTheme=null;try{storedTheme=localStorage.getItem("theme")}catch(e){}var prefersDark=false;try{prefersDark=!!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches)}catch(e){}var isDark=modeForced||root.classList.contains("dark")||storedTheme==="dark"||(storedTheme!=="light"&&prefersDark);root.style.colorScheme=isDark?"dark":"light";if(spec&&spec.bg){var startupBg=isDark?spec.bg.dark:spec.bg.light;root.style.setProperty("--app-startup-background",startupBg);root.style.backgroundColor=startupBg;var metas=document.querySelectorAll('meta[name="theme-color"]');for(var i=0;i<metas.length;i++){metas[i].remove()}var meta=document.createElement("meta");meta.name="theme-color";meta.content=startupBg;(document.head||root).appendChild(meta)}}catch(e){}})();`
}

export const themePackBootstrapScript = buildThemePackBootstrapScript()
