export const THEME_PACK_ATTR = "data-alook-theme"
export const THEME_MODE_ATTR = "data-color-mode"
export const THEME_PACK_CHANGE_EVENT = "alook:theme-pack-change"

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
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#fbf4e6",
      dark: "#0f0d09",
    },
  },
  "ai-builders": {
    id: "ai-builders",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#f7faff",
      dark: "#07090e",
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

export function buildThemePackBootstrapScript(): string {
  const packMeta = Object.fromEntries(
    Object.values(THEME_PACK_RUNTIME_META).map((pack) => [
      pack.id,
      [
        pack.supportedModes.length === 1 && pack.supportedModes[0] === "dark" ? 1 : 0,
        pack.startupBackground.light,
        pack.startupBackground.dark,
      ],
    ]),
  )
  const cleanBg = [CLEAN_WARM_STARTUP_BACKGROUND.light, CLEAN_WARM_STARTUP_BACKGROUND.dark]
  return `(function(){try{var p=location.pathname||"",d=/^\\/(?:c\\/)?demo(?:\\/|$)/.test(p),c=!d&&/^\\/c(?:\\/|$)/.test(p),b=/^\\/brand-visual(?:\\/|$)/.test(p),l=/^\\/(?:$|pricing$|contact$|download$|(?:agents|compare)(?:\\/|$))/.test(p),k=${serializeInlineScriptValue(packMeta)},o=({}).hasOwnProperty,def=${serializeInlineScriptValue(DEFAULT_THEME_PACK_ID)},id=def;if(d||b){var q=new URLSearchParams(location.search).get("theme");if(q==="default")id=def;else if(q&&o.call(k,q))id=q}var u=document,r=u.documentElement,cl=r.classList;function sa(a,v){r.setAttribute(a,v)}function sp(a,v){r.style.setProperty(a,v)}sa(${serializeInlineScriptValue(THEME_PACK_ATTR)},id);if(c)sa("data-community-shell-active","true");if(d)sa("data-preview-root","true");if(l)sa("data-landing-page","true");var s=o.call(k,id)?k[id]:k[def],f=!!(s&&s[0]);if(f){cl.add("dark");cl.remove("light");sa(${serializeInlineScriptValue(THEME_MODE_ATTR)},"dark");sa("data-tn-mode","dark")}var t=null,pd=false;try{t=localStorage.getItem("theme")}catch(e){}try{pd=!!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches)}catch(e){}var dk=f||cl.contains("dark")||t==="dark"||(t!=="light"&&pd);r.style.colorScheme=dk?"dark":"light";var bg=s?s[dk?2:1]:"";if((c||d||b)&&id===def){var ps=${serializeInlineScriptValue(DEFAULT_PERSONAL_STYLE_PACK)},pp=${serializeInlineScriptValue(DEFAULT_PERSONAL_PRESET_ID)},cb=${serializeInlineScriptValue(cleanBg)},pr=null;try{pr=JSON.parse(localStorage.getItem(${serializeInlineScriptValue(PERSONAL_APPEARANCE_STORAGE_KEY)})||"null")}catch(e){}if(pr&&typeof pr==="object"){if(pr.stylePack==="clean-warm")ps="clean-warm";if(/^(cobalt|terracotta|matcha|amber|slate|plum)$/.test(pr.preset||""))pp=pr.preset;if(ps==="clean-warm")bg=cb[dk?1:0];var ca=pr.cache,cbg=ca&&ca.bg&&(dk?ca.bg.dark:ca.bg.light);if(/^#[0-9a-fA-F]{6}$/.test(cbg||""))bg=cbg;var vm=ca&&ca.vars&&(dk?ca.vars.dark:ca.vars.light);if(vm&&typeof vm==="object"){for(var vk in vm){if(o.call(vm,vk)&&/^--(primary(-foreground)?|ring|link|accent|sidebar(-accent)?|surface-(selected|base|raised|recessed)|tn-(blue(-top|-side|-tint)?|neon|paper(-raised)?|body(-top)?|plastic(-top|-side)?|recessed-background|line|hair)|background|card|muted(-foreground)?|foreground|border|input|app-frame|settings-frame)$/.test(vk)){var vv=vm[vk];if(typeof vv==="string"&&vv.length<65&&!/[;{}<>]/.test(vv))sp(vk,vv)}}}}sa(${serializeInlineScriptValue(PERSONAL_STYLE_ATTR)},ps);sa(${serializeInlineScriptValue(PERSONAL_PRESET_ATTR)},pp)}if(bg){sp("--app-startup-background",bg);r.style.backgroundColor=bg;var ms=u.querySelectorAll('meta[name="theme-color"]');for(var i=0;i<ms.length;i++)ms[i].remove();var m=u.createElement("meta");m.name="theme-color";m.content=bg;(u.head||r).appendChild(m)}}catch(e){}})();`
}

export function buildCleanWarmBodyClassBootstrapScript(bodyClass = "alook-tn"): string {
  return `(function(){try{if(document.documentElement.getAttribute(${serializeInlineScriptValue(PERSONAL_STYLE_ATTR)})==="clean-warm")document.body.classList.remove(${serializeInlineScriptValue(bodyClass)})}catch(e){}})();`
}
