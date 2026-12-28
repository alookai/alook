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
  dark: "#100c0a",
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
  const bootstrapVarPattern = [
    "^--(primary(-foreground)?|ring|link|accent|sidebar(-accent)?",
    "|surface-(selected|base|raised|recessed)",
    "|tn-(blue(-top|-side|-tint)?|neon|paper(-raised)?|body(-top)?",
    "|plastic(-top|-side)?|recessed-background|line|hair)",
    "|background|card|popover|secondary|muted(-foreground)?",
    "|foreground|border|input|app-frame|settings-frame)$",
  ].join("")
  return [
    '(function(){try{var p=location.pathname||"",',
    'd=/^\\/(?:c\\/)?demo(?:\\/|$)/.test(p),',
    'c=!d&&/^\\/c(?:\\/|$)/.test(p),',
    'b=/^\\/brand-visual(?:\\/|$)/.test(p),',
    'l=/^\\/(?:$|pricing$|contact$|download$|(?:agents|compare)(?:\\/|$))/.test(p),',
    `k=${serializeInlineScriptValue(packMeta)},`,
    `o=({}).hasOwnProperty,def=${serializeInlineScriptValue(DEFAULT_THEME_PACK_ID)},id=def;`,
    'if(d||b){var q=new URLSearchParams(location.search).get("theme");',
    'if(q==="default")id=def;else if(q&&o.call(k,q))id=q}',
    'var u=document,r=u.documentElement,cl=r.classList;',
    'function sa(a,v){r.setAttribute(a,v)}function sp(a,v){r.style.setProperty(a,v)}',
    `sa(${serializeInlineScriptValue(THEME_PACK_ATTR)},id);`,
    'if(c)sa("data-community-shell-active","true");',
    'if(d)sa("data-preview-root","true");',
    'if(l)sa("data-landing-page","true");',
    'var s=o.call(k,id)?k[id]:k[def],f=!!(s&&s[0]);',
    `if(f){cl.add("dark");cl.remove("light");sa(${serializeInlineScriptValue(THEME_MODE_ATTR)},"dark");`,
    'sa("data-tn-mode","dark")}',
    'var t=null,pd=false;try{t=localStorage.getItem("theme")}catch(e){}',
    'try{pd=!!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches)}catch(e){}',
    'var dk=f||cl.contains("dark")||t==="dark"||(t!=="light"&&pd);',
    'r.style.colorScheme=dk?"dark":"light";var bg=s?s[dk?2:1]:"";',
    `if((c||d||b)&&id===def){var ps=${serializeInlineScriptValue(DEFAULT_PERSONAL_STYLE_PACK)},`,
    `pp=${serializeInlineScriptValue(DEFAULT_PERSONAL_PRESET_ID)},`,
    `cb=${serializeInlineScriptValue(cleanBg)},pr=null;`,
    `try{pr=JSON.parse(localStorage.getItem(${serializeInlineScriptValue(PERSONAL_APPEARANCE_STORAGE_KEY)})||"null")}`,
    'catch(e){}if(pr&&typeof pr==="object"){if(pr.stylePack==="clean-warm")ps="clean-warm";',
    'if(/^(cobalt|terracotta|matcha|amber|slate|plum)$/.test(pr.preset||""))pp=pr.preset;',
    'if(ps==="clean-warm")bg=cb[dk?1:0];',
    'var ca=pr.cache,cbg=ca&&ca.bg&&(dk?ca.bg.dark:ca.bg.light);',
    'if(/^#[0-9a-fA-F]{6}$/.test(cbg||""))bg=cbg;',
    'var vm=ca&&ca.vars&&(dk?ca.vars.dark:ca.vars.light);',
    `if(vm&&typeof vm==="object"){for(var vk in vm){if(o.call(vm,vk)&&/${bootstrapVarPattern}/.test(vk)){`,
    'var vv=vm[vk];if(typeof vv==="string"&&vv.length<65&&!/[;{}<>]/.test(vv))sp(vk,vv)}}}}',
    `sa(${serializeInlineScriptValue(PERSONAL_STYLE_ATTR)},ps);`,
    `sa(${serializeInlineScriptValue(PERSONAL_PRESET_ATTR)},pp)}`,
    'if(bg){sp("--app-startup-background",bg);r.style.backgroundColor=bg;',
    'var ms=u.querySelectorAll(\'meta[name="theme-color"]\');for(var i=0;i<ms.length;i++)ms[i].remove();',
    'var m=u.createElement("meta");m.name="theme-color";m.content=bg;(u.head||r).appendChild(m)}}catch(e){}})();',
  ].join("")
}

export function buildCleanWarmBodyClassBootstrapScript(bodyClass = "alook-tn"): string {
  return `(function(){try{if(document.documentElement.getAttribute(${serializeInlineScriptValue(PERSONAL_STYLE_ATTR)})==="clean-warm")document.body.classList.remove(${serializeInlineScriptValue(bodyClass)})}catch(e){}})();`
}

const TRANSPARENT_COLORS = new Set(["transparent", "rgba(0, 0, 0, 0)"])
const MAX_VERIFIED_FRAME_PAINT_CACHE_SIZE = 32
let edgeFadePropertyRegistered = false
let activeViewTransitionToken: number | null = null
const transitionSettledListeners = new Set<() => void>()
const themeColorCacheInvalidators = new Set<() => void>()
const verifiedFramePaintColors = new Map<string, string>()

export function onThemeColorCacheInvalidated(listener: () => void): () => void {
  themeColorCacheInvalidators.add(listener)
  return () => {
    themeColorCacheInvalidators.delete(listener)
  }
}

export function invalidateThemeColorCache(): void {
  verifiedFramePaintColors.clear()
  for (const listener of themeColorCacheInvalidators) {
    listener()
  }
}

export function isThemeViewTransitionActive(): boolean {
  return activeViewTransitionToken !== null
}

export function onThemeViewTransitionSettled(listener: () => void): () => void {
  transitionSettledListeners.add(listener)
  return () => {
    transitionSettledListeners.delete(listener)
  }
}

export function setActiveThemeViewTransitionToken(token: number | null): void {
  activeViewTransitionToken = token
}

export function releaseActiveThemeViewTransitionToken(token: number): boolean {
  if (activeViewTransitionToken !== token) return false
  activeViewTransitionToken = null
  return true
}

export function notifyThemeViewTransitionSettled(): void {
  for (const listener of transitionSettledListeners) {
    listener()
  }
}

export function clearThemeViewTransitionState(): void {
  activeViewTransitionToken = null
  transitionSettledListeners.clear()
  invalidateThemeColorCache()
}

function readConcreteInlineBackground(el: HTMLElement): string {
  const inline = el.style?.backgroundColor?.trim() ?? ""
  if (!inline || inline.includes("var(") || TRANSPARENT_COLORS.has(inline)) return ""
  return inline
}

function resolveFramePaintCacheKey(doc: Document, surface: HTMLElement): string | null {
  if (surface.getAttribute("data-slot") !== "community-frame-paint") return null
  if (typeof surface.closest === "function" && surface.closest("[data-community-startup-frame]")) {
    return null
  }
  const root = doc.documentElement
  const rootMode = root.classList.contains("dark")
    ? "dark"
    : root.classList.contains("light")
      ? "light"
      : (root.getAttribute(THEME_MODE_ATTR) ?? "")
  const inlineFrameVar = surface.style?.getPropertyValue("--app-frame")?.trim() ?? ""
  return [
    root.getAttribute(THEME_PACK_ATTR) ?? "",
    root.getAttribute(PERSONAL_STYLE_ATTR) ?? "",
    root.getAttribute(PERSONAL_PRESET_ATTR) ?? "",
    rootMode,
    surface.getAttribute(THEME_PACK_ATTR) ?? "",
    surface.getAttribute(PERSONAL_STYLE_ATTR) ?? "",
    surface.getAttribute(PERSONAL_PRESET_ATTR) ?? "",
    surface.getAttribute(THEME_MODE_ATTR) ?? "",
    inlineFrameVar,
  ].join("|")
}

function registerNonInheritedEdgeFadeProperty(): void {
  if (edgeFadePropertyRegistered) return
  edgeFadePropertyRegistered = true
  if (typeof CSS === "undefined" || typeof CSS.registerProperty !== "function") return
  try {
    CSS.registerProperty({
      name: "--app-edge-fade-color",
      syntax: "*",
      inherits: false,
    })
  } catch {
    // Already registered in this document.
  }
}

export function syncThemeColorToVisibleBackground(
  doc: Document = document,
  readStyle: typeof getComputedStyle = getComputedStyle,
): void {
  const pathname = doc.location?.pathname
  const initialSurface = pathname === "/c" || pathname?.startsWith("/c/")
    ? doc.querySelector<HTMLElement>('[data-community-startup-frame] [data-slot="community-frame-paint"]')
      ?? doc.querySelector<HTMLElement>('[data-slot="community-shell-root"] [data-community-mobile-surface]')
      ?? doc.querySelector<HTMLElement>('[data-slot="community-shell-root"] [data-slot="community-frame-paint"]')
    : null
  const useDefaultReader = typeof getComputedStyle === "function" && readStyle === getComputedStyle
  const cacheKey = useDefaultReader && initialSurface
    ? resolveFramePaintCacheKey(doc, initialSurface)
    : null
  let surface = initialSurface
  let backgroundColor = ""
  if (useDefaultReader && initialSurface) {
    backgroundColor = readConcreteInlineBackground(initialSurface)
    if (!backgroundColor && cacheKey && isThemeViewTransitionActive()) {
      backgroundColor = verifiedFramePaintColors.get(cacheKey) ?? ""
    }
  }
  if (!backgroundColor) {
    while (surface) {
      backgroundColor = readStyle(surface).backgroundColor.trim()
      if (backgroundColor && !TRANSPARENT_COLORS.has(backgroundColor)) break
      surface = surface.parentElement
    }
    if (cacheKey && surface === initialSurface && backgroundColor && !TRANSPARENT_COLORS.has(backgroundColor)) {
      if (verifiedFramePaintColors.size >= MAX_VERIFIED_FRAME_PAINT_CACHE_SIZE) {
        verifiedFramePaintColors.clear()
      }
      verifiedFramePaintColors.set(cacheKey, backgroundColor)
    }
  }

  const previousEdgeColor = doc.body.style.getPropertyValue("--app-edge-fade-color")
  let clearedEdgeForBodyRead = false
  if (!surface) {
    const root = doc.documentElement
    const bodyReadsEdgeVar = Boolean(
      previousEdgeColor
      && typeof doc.body.style.removeProperty === "function"
      && (root?.hasAttribute?.("data-community-shell-active")
        || root?.hasAttribute?.("data-community-startup-active")),
    )
    if (bodyReadsEdgeVar) {
      doc.body.style.removeProperty("--app-edge-fade-color")
      clearedEdgeForBodyRead = true
    }
    backgroundColor = readStyle(doc.body).backgroundColor.trim()
  }
  if (!backgroundColor || TRANSPARENT_COLORS.has(backgroundColor)) {
    if (clearedEdgeForBodyRead && previousEdgeColor) {
      doc.body.style.setProperty("--app-edge-fade-color", previousEdgeColor)
    }
    return
  }
  registerNonInheritedEdgeFadeProperty()

  let changed = false
  if (doc.documentElement?.style && doc.documentElement.style.backgroundColor !== backgroundColor) {
    doc.documentElement.style.backgroundColor = backgroundColor
  }
  if (previousEdgeColor !== backgroundColor) {
    doc.body.style.setProperty("--app-edge-fade-color", backgroundColor)
    changed = true
  } else if (clearedEdgeForBodyRead) {
    doc.body.style.setProperty("--app-edge-fade-color", backgroundColor)
  }

  let themeColorMetas = Array.from(
    doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
  )

  if (themeColorMetas.length === 0) {
    const themeColorMeta = doc.createElement("meta")
    themeColorMeta.name = "theme-color"
    doc.head.appendChild(themeColorMeta)
    themeColorMetas = [themeColorMeta]
  } else if (themeColorMetas.length > 1 && doc.head && typeof themeColorMetas[1]?.remove === "function") {
    // Collapse duplicate media-scoped theme-color tags so iOS Safari evaluates one authoritative color.
    for (const extra of themeColorMetas.slice(1)) {
      extra.remove()
    }
    themeColorMetas = [themeColorMetas[0]!]
    changed = true
  }

  for (const themeColorMeta of themeColorMetas) {
    let metaUpdated = false
    if (typeof themeColorMeta.hasAttribute === "function" && themeColorMeta.hasAttribute("media")) {
      themeColorMeta.removeAttribute("media")
      metaUpdated = true
    }
    if (themeColorMeta.content !== backgroundColor) {
      themeColorMeta.content = backgroundColor
      metaUpdated = true
    }
    if (metaUpdated) {
      changed = true
      if (doc.head && themeColorMeta.parentNode === doc.head && typeof doc.head.appendChild === "function") {
        // Re-inserting into <head> forces WebKit/iOS Safari to re-evaluate theme-color
        // while preserving element identity for observers and tests.
        doc.head.appendChild(themeColorMeta)
      }
    }
  }
  if (changed) doc.defaultView?.dispatchEvent(new Event("alook:theme-color-change"))
}
