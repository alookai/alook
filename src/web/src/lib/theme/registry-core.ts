export const THEME_PACK_ATTR = "data-alook-theme"
export const THEME_MODE_ATTR = "data-color-mode"
export const THEME_PACK_CHANGE_EVENT = "alook:theme-pack-change"

export const PERSONAL_APPEARANCE_STORAGE_KEY = "alook-personal-appearance:v1"
export const PERSONAL_STYLE_ATTR = "data-alook-style"
export const PERSONAL_PRESET_ATTR = "data-alook-preset"
export const THEME_SWITCHING_ATTR = "data-theme-switching"
export const THEME_PORTAL_HOST_ATTR = "data-theme-portal-host"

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
export type ThemePackId =
  | "technostalgia"
  | "studio"
  | "forest"
  | "terminal"
  | "nordic"
  | "terracotta"
  | "festive-lights"
  | "ai-builders"
  | "ai-agents-berlin"
  | "sf-build-night"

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
  studio: {
    id: "studio",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#f9f9f8",
      dark: "#111113",
    },
  },
  forest: {
    id: "forest",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#f5f8f5",
      dark: "#0c130f",
    },
  },
  terminal: {
    id: "terminal",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#faf6ee",
      dark: "#0b0c0e",
    },
  },
  nordic: {
    id: "nordic",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#f5f8fb",
      dark: "#0c1219",
    },
  },
  terracotta: {
    id: "terracotta",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#faf5f0",
      dark: "#130e0c",
    },
  },
  "festive-lights": {
    id: "festive-lights",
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
  "ai-agents-berlin": {
    id: "ai-agents-berlin",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#f4f3ef",
      dark: "#090b12",
    },
  },
  "sf-build-night": {
    id: "sf-build-night",
    supportedModes: ["light", "dark"],
    defaultMode: "light",
    startupBackground: {
      light: "#f5f6f1",
      dark: "#0e0f0f",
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
      `${pack.supportedModes.length === 1 && pack.supportedModes[0] === "dark" ? "!" : ""}`
        + `${pack.startupBackground.light.slice(1)}${pack.startupBackground.dark.slice(1)}`,
    ]),
  )
  const cleanBg =
    `${CLEAN_WARM_STARTUP_BACKGROUND.light.slice(1)}${CLEAN_WARM_STARTUP_BACKGROUND.dark.slice(1)}`
  const bootstrapVarPattern = [
    "^--((primary|muted)(-foreground)?|ring|link|accent|sidebar(-accent)?",
    "|surface-(selected|base|raised|recessed)",
    "|tn-(blue(-top|-side|-tint)?|neon|paper(-raised)?|body(-top)?",
    "|plastic(-top|-side)?|recessed-background|line|hair)",
    "|background|card|popover|secondary",
    "|foreground|border|input|(app|settings)-frame)$",
  ].join("")
  const stripData = (attr: string) => (attr.startsWith("data-") ? attr.slice(5) : attr)
  const psInit =
    DEFAULT_PERSONAL_STYLE_PACK === DEFAULT_THEME_PACK_ID
      ? "def"
      : serializeInlineScriptValue(DEFAULT_PERSONAL_STYLE_PACK)
  return [
    '(function(){try{var p=location.pathname||"",D="dark",L="light",C="clean-warm",W="true",O="object",',
    'd=/^\\/(?:c\\/)?demo(?:\\/|$)/.test(p),c=!d&&/^\\/c(?:\\/|$)/.test(p),',
    'b=/^\\/brand-visual(?:\\/|$)/.test(p),',
    'l=/^\\/(?:$|pricing$|contact$|download$|(?:agents|compare)(?:\\/|$))/.test(p),',
    `k=${serializeInlineScriptValue(packMeta)},`,
    `o=({}).hasOwnProperty,def=${serializeInlineScriptValue(DEFAULT_THEME_PACK_ID)},id=def;`,
    'if(d||b){var q=new URLSearchParams(location.search).get("theme");if(q&&o.call(k,q))id=q}',
    'var u=document,r=u.documentElement,cl=r.classList,S=r.style,w=window;',
    'function sa(a,v){r.setAttribute("data-"+a,v)}function sp(a,v){S.setProperty(a,v)}',
    'function gi(x){try{return localStorage.getItem(x)}catch(e){}}',
    `sa(${serializeInlineScriptValue(stripData(THEME_PACK_ATTR))},id);`,
    'c&&sa("community-shell-active",W);d&&sa("preview-root",W);l&&sa("landing-page",W);',
    'var s=k[id],f=!!s&&s[0]==="!",bi=+f;',
    `if(f){cl.add(D);cl.remove(L);sa(${serializeInlineScriptValue(stripData(THEME_MODE_ATTR))},D);`,
    'sa("tn-mode",D)}',
    'var t=gi("theme"),pd;try{pd=!!(w.matchMedia&&w.matchMedia("(prefers-color-scheme: dark)").matches)}catch(e){}',
    'var dk=f||cl.contains(D)||t===D||(t!==L&&pd),M=dk?D:L,j=dk?6:0;',
    'S.colorScheme=M;var bg=s?"#"+s.slice(bi+j,bi+j+6):"";',
    `if((c||d||b)&&id===def){var ps=${psInit},`,
    `pp=${serializeInlineScriptValue(DEFAULT_PERSONAL_PRESET_ID)},`,
    `cb=${serializeInlineScriptValue(cleanBg)},pr;`,
    `try{pr=JSON.parse(gi(${serializeInlineScriptValue(PERSONAL_APPEARANCE_STORAGE_KEY)}))}catch(e){}`,
    'if(pr&&typeof pr===O){if(pr.stylePack===C)ps=C;',
    'if(/^(cobalt|terracotta|matcha|amber|slate|plum)$/.test(pr.preset))pp=pr.preset;',
    'if(ps===C)bg="#"+cb.slice(j,j+6);',
    'var ca=pr.cache,cbg=ca&&ca.bg&&ca.bg[M];',
    'if(/^#[0-9a-f]{6}$/i.test(cbg))bg=cbg;',
    'var vm=ca&&ca.vars&&ca.vars[M];',
    `if(vm&&typeof vm===O){for(var vk in vm){if(o.call(vm,vk)&&/${bootstrapVarPattern}/.test(vk)){`,
    'var vv=vm[vk];if(""+vv===vv&&vv.length<65&&!/[;{}<>]/.test(vv))sp(vk,vv)}}}}',
    `sa(${serializeInlineScriptValue(stripData(PERSONAL_STYLE_ATTR))},ps);`,
    `sa(${serializeInlineScriptValue(stripData(PERSONAL_PRESET_ATTR))},pp)}`,
    'if(bg){sp("--app-startup-background",bg);S.backgroundColor=bg;',
    'for(var ms=u.querySelectorAll(\'meta[name="theme-color"]\'),i=ms.length;i--;)ms[i].remove();',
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
const verifiedFramePaintColors = new Map<string, string>()
let themeColorCacheEpoch = 0

export function getThemeColorCacheEpoch(): number {
  return themeColorCacheEpoch
}

export function invalidateThemeColorCache(): void {
  themeColorCacheEpoch += 1
  verifiedFramePaintColors.clear()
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
