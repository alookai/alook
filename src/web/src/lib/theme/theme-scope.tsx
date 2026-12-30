"use client"

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react"
import { useTheme } from "next-themes"
import {
  parseServerThemeConfig,
  resolveServerThemePaletteInput,
  type ServerThemeConfig,
  type ServerThemeMode,
  type ServerThemeSurfaceConfig,
} from "@alook/shared/server-theme"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  getThemePack,
  isThemePackId,
  packSupportsMode,
  resolveEffectiveMode,
  resolveThemePackId,
  type ThemeMode,
  type ThemePackId,
} from "./registry"
import { getDynamicPartnerThemePack } from "./pack-registry-runtime"
import {
  getThemeColorCacheEpoch,
  isThemeViewTransitionActive,
} from "./registry-core"
import { useThemePack } from "./theme-context"
import {
  PortalContainerScopeProvider,
  usePortalContainer,
} from "./portal-container"
import {
  CLEAN_WARM_STARTUP_BACKGROUND,
  DEFAULT_PERSONAL_PRESET_ID,
  DEFAULT_PERSONAL_STYLE_PACK,
  PERSONAL_PRESET_ATTR,
  PERSONAL_STYLE_ATTR,
  resolveRuntimeGlobalServerThemePolicy,
  usePersonalAppearance,
  type GlobalServerThemePolicy,
  type PersonalPalettePresetId,
  type PersonalStylePack,
} from "./personal-appearance"
import { compilePersonalPresetInlineStyle } from "./personal-appearance-compiler"
import { TECHNOSTALGIA_THEME_CLASS } from "@/components/brand/technostalgia"
import {
  THEME_PORTAL_HOST_ATTR,
  THEME_SCOPE_MODE_ATTR,
  compilePaletteInlineStyle,
  compileServerThemeConfig,
  createThemeScope,
  type AnyThemePackId,
  type ResolvedThemeScope,
} from "./pack-contract"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { useEnsureThemePack, useThemePackLoadVersion } from "@/hooks/use-theme-pack-assets"

const SERVER_THEME_MODE_OVERRIDES_STORAGE_KEY = "alook-server-theme-mode-overrides"
const SERVER_THEME_OPT_OUTS_STORAGE_KEY = "alook-server-theme-opt-outs"
const BOOTSTRAP_PALETTE_VAR_RE =
  /^--(primary(-foreground)?|ring|link|accent|sidebar(-accent)?|surface-(selected|base|raised|recessed)|tn-(blue(-top|-side|-tint)?|neon|paper(-raised)?|body(-top)?|plastic(-top|-side)?|recessed-background|line|hair)|background|card|muted(-foreground)?|foreground|border|input|app-frame|settings-frame)$/

let personalRootSyncMountCount = 0

function clearRootBootstrapPaletteVars(
  root: HTMLElement,
  keepVars?: Readonly<Record<string, string>>,
) {
  for (let i = root.style.length - 1; i >= 0; i -= 1) {
    const prop = root.style.item(i)
    if (BOOTSTRAP_PALETTE_VAR_RE.test(prop) && (!keepVars || !(prop in keepVars))) {
      root.style.removeProperty(prop)
    }
  }
}

type ServerModeOverrideMap = Readonly<Record<string, ServerThemeMode>>
type ServerOptOutMap = Readonly<Record<string, true>>

const CACHE_UNSET = Symbol("unset")
const EMPTY_MODE_OVERRIDES: ServerModeOverrideMap = {}
const EMPTY_OPT_OUTS: ServerOptOutMap = {}
const modeOverrideListeners = new Set<() => void>()
const optOutListeners = new Set<() => void>()
let cachedModeOverridesRaw: string | null | typeof CACHE_UNSET = CACHE_UNSET
let cachedModeOverridesValue: ServerModeOverrideMap = EMPTY_MODE_OVERRIDES
let cachedOptOutsRaw: string | null | typeof CACHE_UNSET = CACHE_UNSET
let cachedOptOutsValue: ServerOptOutMap = EMPTY_OPT_OUTS

function emitModeOverridesChange() {
  for (const listener of modeOverrideListeners) listener()
}

function emitOptOutsChange() {
  for (const listener of optOutListeners) listener()
}

function resetServerThemeStorageCache() {
  cachedModeOverridesRaw = CACHE_UNSET
  cachedModeOverridesValue = EMPTY_MODE_OVERRIDES
  cachedOptOutsRaw = CACHE_UNSET
  cachedOptOutsValue = EMPTY_OPT_OUTS
  emitModeOverridesChange()
  emitOptOutsChange()
}

registerAccountStorageResetListener(resetServerThemeStorageCache)

function subscribeServerModeOverrides(listener: () => void) {
  modeOverrideListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SERVER_THEME_MODE_OVERRIDES_STORAGE_KEY) {
      listener()
    }
  }
  window.addEventListener("storage", onStorage)
  return () => {
    modeOverrideListeners.delete(listener)
    window.removeEventListener("storage", onStorage)
  }
}

function subscribeServerOptOuts(listener: () => void) {
  optOutListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SERVER_THEME_OPT_OUTS_STORAGE_KEY) {
      listener()
    }
  }
  window.addEventListener("storage", onStorage)
  return () => {
    optOutListeners.delete(listener)
    window.removeEventListener("storage", onStorage)
  }
}

function readServerOptOuts(): ServerOptOutMap {
  try {
    const raw = window.localStorage.getItem(SERVER_THEME_OPT_OUTS_STORAGE_KEY)
    if (raw === cachedOptOutsRaw) return cachedOptOutsValue
    cachedOptOutsRaw = raw
    if (!raw) {
      cachedOptOutsValue = EMPTY_OPT_OUTS
      return cachedOptOutsValue
    }
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      cachedOptOutsValue = EMPTY_OPT_OUTS
      return cachedOptOutsValue
    }
    const next: Record<string, true> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (value === true) next[key] = true
    }
    cachedOptOutsValue = next
    return cachedOptOutsValue
  } catch {
    return EMPTY_OPT_OUTS
  }
}

function readServerOptOutsSnapshot(): ServerOptOutMap {
  return EMPTY_OPT_OUTS
}

export function setServerThemeOptOut(serverId: string, optOut: boolean) {
  try {
    const current: Record<string, true> = { ...readServerOptOuts() }
    if (optOut) current[serverId] = true
    else delete current[serverId]
    if (Object.keys(current).length === 0) {
      window.localStorage.removeItem(SERVER_THEME_OPT_OUTS_STORAGE_KEY)
    } else {
      window.localStorage.setItem(SERVER_THEME_OPT_OUTS_STORAGE_KEY, JSON.stringify(current))
    }
    cachedOptOutsRaw = CACHE_UNSET
  } catch {}
  emitOptOutsChange()
}

export function useServerThemeOptOut(serverId: string | null | undefined): boolean {
  const optOuts = useSyncExternalStore(
    subscribeServerOptOuts,
    readServerOptOuts,
    readServerOptOutsSnapshot,
  )
  return Boolean(serverId && optOuts[serverId])
}

export function resolveServerThemePackId(
  serverThemeRaw: string | null | undefined,
): ThemePackId {
  const parsed = parseServerThemeConfig(serverThemeRaw)
  return resolveThemePackId(parsed?.pack)
}

export function resolveServerThemePackSlug(
  serverThemeRaw: string | null | undefined,
): AnyThemePackId {
  const parsed = parseServerThemeConfig(serverThemeRaw)
  if (!parsed || !parsed.pack || parsed.pack === "default") return DEFAULT_THEME_PACK_ID
  return parsed.pack
}

function readServerModeOverrides(): ServerModeOverrideMap {
  try {
    const raw = window.localStorage.getItem(SERVER_THEME_MODE_OVERRIDES_STORAGE_KEY)
    if (raw === cachedModeOverridesRaw) return cachedModeOverridesValue
    cachedModeOverridesRaw = raw
    if (!raw) {
      cachedModeOverridesValue = EMPTY_MODE_OVERRIDES
      return cachedModeOverridesValue
    }
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      cachedModeOverridesValue = EMPTY_MODE_OVERRIDES
      return cachedModeOverridesValue
    }
    const next: Record<string, ServerThemeMode> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (value === "inherit" || value === "light" || value === "dark") {
        next[key] = value
      }
    }
    cachedModeOverridesValue = next
    return cachedModeOverridesValue
  } catch {
    return EMPTY_MODE_OVERRIDES
  }
}

function readServerModeOverridesSnapshot(): ServerModeOverrideMap {
  return EMPTY_MODE_OVERRIDES
}

export function setServerThemeModeOverride(serverId: string, mode: ServerThemeMode) {
  try {
    const current = { ...readServerModeOverrides() }
    if (mode === "inherit") delete current[serverId]
    else current[serverId] = mode
    if (Object.keys(current).length === 0) {
      window.localStorage.removeItem(SERVER_THEME_MODE_OVERRIDES_STORAGE_KEY)
    } else {
      window.localStorage.setItem(SERVER_THEME_MODE_OVERRIDES_STORAGE_KEY, JSON.stringify(current))
    }
    cachedModeOverridesRaw = CACHE_UNSET
  } catch {}
  emitModeOverridesChange()
}

export function useServerThemeModeOverride(serverId: string | null | undefined): ServerThemeMode {
  const modeOverrides = useSyncExternalStore(
    subscribeServerModeOverrides,
    readServerModeOverrides,
    readServerModeOverridesSnapshot,
  )
  return (serverId && modeOverrides[serverId]) || "inherit"
}

function parseQueryServerTheme(search: string): ServerThemeConfig | null {
  try {
    const raw = new URLSearchParams(search).get("serverTheme")?.trim()
    if (!raw) return null
    const [packPart, modePart] = raw.split(":")
    const parsed = parseServerThemeConfig(packPart)
    if (!parsed) return null
    const mode: ServerThemeMode = modePart === "light" || modePart === "dark" ? modePart : parsed.mode
    return { ...parsed, mode }
  } catch {
    return null
  }
}

export { createThemeScope }

export function resolveEffectiveServerThemePolicy(
  globalPolicy: GlobalServerThemePolicy = "follow",
  userOptedOut = false,
): GlobalServerThemePolicy {
  if (globalPolicy === "personal-only" || userOptedOut) return "personal-only"
  return globalPolicy
}

function mergeScopedInlineStyle(
  base: Readonly<Record<string, string>> | undefined,
  override: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!base && !override) return undefined
  if (!base) return { ...override }
  if (!override) return { ...base }
  return { ...base, ...override }
}

export function resolveServerThemeScope({
  serverId,
  serverThemeRaw,
  userModeOverride,
  userOptedOut = false,
  serverPolicy = "follow",
  allowPolarityFlip = false,
  shellPackId,
  shellMode,
  shellStylePack = DEFAULT_PERSONAL_STYLE_PACK,
  shellPreset = DEFAULT_PERSONAL_PRESET_ID,
  shellInlineStyle,
}: {
  serverId: string
  serverThemeRaw: string | null | undefined
  userModeOverride?: ServerThemeMode | null
  userOptedOut?: boolean
  serverPolicy?: GlobalServerThemePolicy
  allowPolarityFlip?: boolean
  shellPackId: AnyThemePackId
  shellMode: ThemeMode
  shellStylePack?: PersonalStylePack
  shellPreset?: PersonalPalettePresetId
  shellInlineStyle?: Readonly<Record<string, string>>
}): ResolvedThemeScope {
  const effectivePolicy = resolveEffectiveServerThemePolicy(serverPolicy, userOptedOut)
  if (effectivePolicy === "personal-only") {
    return createThemeScope({
      scopeId: `server:${serverId}`,
      packId: shellPackId,
      mode: shellMode,
      stylePack: shellStylePack,
      preset: shellPreset,
      inlineStyle: shellInlineStyle,
      degradedToAccentOnly: false,
    })
  }
  const parsed = parseServerThemeConfig(serverThemeRaw)
  if (!parsed) {
    return createThemeScope({
      scopeId: `server:${serverId}`,
      packId: shellPackId,
      mode: shellMode,
      stylePack: shellStylePack,
      preset: shellPreset,
      inlineStyle: shellInlineStyle,
      degradedToAccentOnly: false,
    })
  }
  const packSlug = resolveServerThemePackSlug(serverThemeRaw)
  const isBuiltinPack = isThemePackId(packSlug)
  const pack = getThemePack(packSlug)
  const dynamicEntry = isBuiltinPack ? null : getDynamicPartnerThemePack(packSlug)
  if (effectivePolicy === "accent-only") {
    const explicitPalette = resolveServerThemePaletteInput(parsed, shellMode)
    const fallbackSwatchAccent = dynamicEntry?.config.swatch[shellMode].primary
    const accent =
      explicitPalette?.accent
      ?? (isBuiltinPack ? pack.lightFallbackAccent : fallbackSwatchAccent)
    if (!accent && packSlug === shellPackId) {
      return createThemeScope({
        scopeId: `server:${serverId}`,
        packId: shellPackId,
        mode: shellMode,
        stylePack: shellStylePack,
        preset: shellPreset,
        inlineStyle: shellInlineStyle,
        degradedToAccentOnly: false,
      })
    }
    const accentInlineStyle = compilePaletteInlineStyle(
      { accent: accent ?? "#3d67a8" },
      shellMode,
    )
    return createThemeScope({
      scopeId: `server:${serverId}`,
      packId: shellPackId,
      mode: shellMode,
      stylePack: shellStylePack,
      preset: shellPreset,
      inlineStyle: mergeScopedInlineStyle(shellInlineStyle, accentInlineStyle),
      degradedToAccentOnly: true,
      sourcePackId: packSlug,
    })
  }
  const serverForcesDark =
    (isBuiltinPack && !packSupportsMode(pack, "light"))
    || (packSlug !== DEFAULT_THEME_PACK_ID && parsed.mode === "dark")
  if (
    !allowPolarityFlip
    && shellMode === "light"
    && serverForcesDark
    && userModeOverride !== "dark"
  ) {
    const explicitPalette = resolveServerThemePaletteInput(parsed, "light")
    const fallbackAccent = isBuiltinPack
      ? (pack.lightFallbackAccent ?? "#3d67a8")
      : (dynamicEntry?.config.swatch.light.primary ?? "#3d67a8")
    const fallbackInput = explicitPalette ?? {
      accent: fallbackAccent,
      ...(isBuiltinPack && pack.lightFallbackSurfaceTint !== undefined
        ? { surfaceTint: pack.lightFallbackSurfaceTint }
        : {}),
    }
    const legacyLight = parsed.tokens?.light
    const surface: ServerThemeSurfaceConfig | undefined = parsed.surface ?? (
      legacyLight
        ? {
          ...(legacyLight.radiusScale ? { radiusScale: legacyLight.radiusScale } : {}),
          ...(legacyLight.fontPreset ? { fontPreset: legacyLight.fontPreset } : {}),
          ...(legacyLight.surfaceTexture ? { texture: legacyLight.surfaceTexture } : {}),
        }
        : undefined
    )
    const inlineStyle = compilePaletteInlineStyle(fallbackInput, "light", surface)
    return createThemeScope({
      scopeId: `server:${serverId}`,
      packId: shellPackId,
      mode: "light",
      stylePack: shellStylePack,
      preset: shellPreset,
      inlineStyle: mergeScopedInlineStyle(shellInlineStyle, inlineStyle),
      degradedToAccentOnly: true,
      sourcePackId: packSlug,
    })
  }
  const requestedMode: ServerThemeMode =
    userModeOverride === "light" || userModeOverride === "dark"
      ? userModeOverride
      : parsed.mode ?? "inherit"
  const effectiveMode = isBuiltinPack
    ? resolveEffectiveMode(
      pack,
      requestedMode === "inherit" ? shellMode : requestedMode,
      shellMode,
    )
    : (requestedMode === "inherit" ? shellMode : requestedMode)
  const inlineStyle = compileServerThemeConfig(parsed, effectiveMode)
  const inheritedInlineStyle =
    packSlug === shellPackId && !inlineStyle && effectiveMode === shellMode
      ? shellInlineStyle
      : inlineStyle
  return createThemeScope({
    scopeId: `server:${serverId}`,
    packId: packSlug,
    mode: effectiveMode,
    stylePack: packSlug === shellPackId ? shellStylePack : DEFAULT_PERSONAL_STYLE_PACK,
    preset: shellPreset,
    inlineStyle: inheritedInlineStyle,
    degradedToAccentOnly: false,
  })
}

export function useHydratedThemeScope(
  scope: ResolvedThemeScope | null,
): ResolvedThemeScope | null {
  const bundle = useEnsureThemePack(scope?.packId)
  const packLoadVersion = useThemePackLoadVersion()
  return useMemo(() => {
    void packLoadVersion
    if (!scope) return null
    const isBuiltin = isThemePackId(scope.packId)
    const dynamicReady = !isBuiltin && Boolean(getDynamicPartnerThemePack(scope.packId))
    const omitTechnostalgia =
      scope.packId === "technostalgia" && scope.stylePack === "clean-warm"
    const nextClassName = !isBuiltin || omitTechnostalgia
      ? ""
      : (bundle?.bodyClass ?? scope.className)
    const stillLoading = scope.revisionKey.includes(":loading:")
    if (nextClassName === scope.className && (!stillLoading || (!bundle && !dynamicReady))) {
      return scope
    }
    const baseStyle = scope.inlineStyle ? { ...scope.inlineStyle } : undefined
    if ((bundle || dynamicReady) && stillLoading && baseStyle) {
      const startupBg = getThemePack(scope.packId).startupBackground[scope.mode]
      if (baseStyle["--background"] === startupBg) delete baseStyle["--background"]
      if (baseStyle["--sidebar"] === startupBg) delete baseStyle["--sidebar"]
    }
    return createThemeScope({
      scopeId: scope.scopeId,
      packId: scope.packId,
      mode: scope.mode,
      stylePack: scope.stylePack,
      preset: scope.preset,
      inlineStyle: baseStyle && Object.keys(baseStyle).length > 0 ? baseStyle : undefined,
      degradedToAccentOnly: scope.degradedToAccentOnly,
      sourcePackId: scope.sourcePackId,
    })
  }, [bundle, packLoadVersion, scope])
}

export function useServerThemeScope(
  serverId: string | null | undefined,
  serverThemeRaw?: string | null,
): ResolvedThemeScope | null {
  const { activePackId, effectiveMode } = useThemePack()
  const personal = usePersonalAppearance()
  const shellScope = useShellThemeScope()
  const packLoadVersion = useThemePackLoadVersion()
  const modeOverrides = useSyncExternalStore(
    subscribeServerModeOverrides,
    readServerModeOverrides,
    readServerModeOverridesSnapshot,
  )
  const optOuts = useSyncExternalStore(
    subscribeServerOptOuts,
    readServerOptOuts,
    readServerOptOutsSnapshot,
  )
  const querySearch = typeof window !== "undefined" ? window.location.search : ""
  const resolved = useMemo(() => {
    void packLoadVersion
    if (!serverId) return null
    const queryConfig = parseQueryServerTheme(querySearch)
    const effectiveRaw = queryConfig ? JSON.stringify(queryConfig) : serverThemeRaw
    const scope = resolveServerThemeScope({
      serverId,
      serverThemeRaw: effectiveRaw,
      userModeOverride: modeOverrides[serverId],
      userOptedOut: !queryConfig && Boolean(optOuts[serverId]),
      serverPolicy: queryConfig ? "follow" : resolveRuntimeGlobalServerThemePolicy(personal.serverPolicy),
      shellPackId: activePackId,
      shellMode: effectiveMode,
      shellStylePack: personal.stylePack,
      shellPreset: personal.preset,
      shellInlineStyle: shellScope.inlineStyle,
    })
    if (
      scope.packId === shellScope.packId
      && scope.mode === shellScope.mode
      && scope.stylePack === shellScope.stylePack
      && scope.preset === shellScope.preset
      && scope.className === shellScope.className
      && !scope.degradedToAccentOnly
      && scope.revisionKey.replace(`server:${serverId}:`, "shell:") === shellScope.revisionKey
    ) {
      return null
    }
    return scope
  }, [
    activePackId,
    effectiveMode,
    modeOverrides,
    optOuts,
    packLoadVersion,
    personal.preset,
    personal.serverPolicy,
    personal.stylePack,
    querySearch,
    serverId,
    serverThemeRaw,
    shellScope,
  ])
  return useHydratedThemeScope(resolved)
}

export function useShellThemeScope(): ResolvedThemeScope {
  const { activePackId, effectiveMode } = useThemePack()
  const personal = usePersonalAppearance()
  const packLoadVersion = useThemePackLoadVersion()
  const resolved = useMemo(() => {
    void packLoadVersion
    const inlineStyle =
      activePackId === "technostalgia"
        ? compilePersonalPresetInlineStyle(personal.preset, effectiveMode, personal.stylePack)
        : undefined
    return createThemeScope({
      scopeId: "shell",
      packId: activePackId,
      mode: effectiveMode,
      stylePack: personal.stylePack,
      preset: personal.preset,
      inlineStyle,
    })
  }, [activePackId, effectiveMode, packLoadVersion, personal.preset, personal.stylePack])

  useLayoutEffect(() => {
    if (typeof document === "undefined" || activePackId !== "technostalgia") return
    const root = document.documentElement
    if (root.getAttribute(PERSONAL_STYLE_ATTR) !== personal.stylePack) {
      root.setAttribute(PERSONAL_STYLE_ATTR, personal.stylePack)
    }
    if (root.getAttribute(PERSONAL_PRESET_ATTR) !== personal.preset) {
      root.setAttribute(PERSONAL_PRESET_ATTR, personal.preset)
    }
    const startupBg =
      personal.cache?.bg[effectiveMode]
      ?? (personal.stylePack === "clean-warm"
        ? CLEAN_WARM_STARTUP_BACKGROUND[effectiveMode]
        : getThemePack(activePackId).startupBackground[effectiveMode])
    if (root.style.getPropertyValue("--app-startup-background") !== startupBg) {
      root.style.setProperty("--app-startup-background", startupBg)
    }
    // Clear only pre-hydration bootstrap palette vars from <html> when PersonalAppearanceRootSync
    // is not managing root vars (e.g. scoped /c shell, preserving --community-shell-prepaint-*).
    if (personalRootSyncMountCount === 0) {
      clearRootBootstrapPaletteVars(root)
    }
  }, [activePackId, effectiveMode, personal.cache, personal.preset, personal.stylePack])

  return useHydratedThemeScope(resolved)!
}

export function PersonalAppearanceRootSync() {
  const { activePackId, effectiveMode, isAppRoute } = useThemePack()
  const personal = usePersonalAppearance()

  useLayoutEffect(() => {
    personalRootSyncMountCount += 1
    return () => {
      personalRootSyncMountCount = Math.max(0, personalRootSyncMountCount - 1)
    }
  }, [])

  useLayoutEffect(() => {
    if (typeof document === "undefined" || !isAppRoute || activePackId !== "technostalgia") return
    const root = document.documentElement
    const body = document.body
    const vars = compilePersonalPresetInlineStyle(personal.preset, effectiveMode, personal.stylePack)
    root.setAttribute(PERSONAL_STYLE_ATTR, personal.stylePack)
    root.setAttribute(PERSONAL_PRESET_ATTR, personal.preset)
    body.classList.toggle(TECHNOSTALGIA_THEME_CLASS, personal.stylePack !== "clean-warm")

    const startupBg =
      vars?.["--background"]
      ?? (personal.stylePack === "clean-warm"
        ? CLEAN_WARM_STARTUP_BACKGROUND[effectiveMode]
        : getThemePack(activePackId).startupBackground[effectiveMode])
    root.style.setProperty("--app-startup-background", startupBg)

    clearRootBootstrapPaletteVars(root, vars)
    if (vars) {
      for (const [key, value] of Object.entries(vars)) {
        root.style.setProperty(key, value)
      }
    }
  }, [activePackId, effectiveMode, isAppRoute, personal.preset, personal.stylePack])

  return null
}

interface ThemeScopeContextValue {
  scope: ResolvedThemeScope | null
  portalContainer: HTMLElement | null
}

const ThemeScopeContext = createContext<ThemeScopeContextValue>({
  scope: null,
  portalContainer: null,
})

function clearPortalHostNode(node: HTMLDivElement) {
  node.setAttribute(THEME_PORTAL_HOST_ATTR, "inherited")
  node.removeAttribute(THEME_PACK_ATTR)
  node.removeAttribute(PERSONAL_STYLE_ATTR)
  node.removeAttribute(PERSONAL_PRESET_ATTR)
  node.removeAttribute(THEME_SCOPE_MODE_ATTR)
  node.removeAttribute(THEME_MODE_ATTR)
  node.removeAttribute("data-tn-mode")
  node.className = ""
  node.style.colorScheme = ""
  const customProps: string[] = []
  for (let i = 0; i < node.style.length; i += 1) {
    const prop = node.style.item(i)
    if (prop.startsWith("--")) customProps.push(prop)
  }
  for (const prop of customProps) {
    node.style.removeProperty(prop)
  }
}

function syncPortalHostNode(
  node: HTMLDivElement,
  scope: ResolvedThemeScope,
  appliedVarKeys: Set<string>,
  hostScopeId: string | null,
) {
  node.setAttribute(THEME_PORTAL_HOST_ATTR, hostScopeId ?? "inherited")
  node.setAttribute(THEME_PACK_ATTR, scope.packId)
  node.setAttribute(PERSONAL_STYLE_ATTR, scope.stylePack ?? DEFAULT_PERSONAL_STYLE_PACK)
  node.setAttribute(PERSONAL_PRESET_ATTR, scope.preset ?? DEFAULT_PERSONAL_PRESET_ID)
  node.setAttribute(THEME_SCOPE_MODE_ATTR, scope.mode)
  node.setAttribute(THEME_MODE_ATTR, scope.mode)
  node.setAttribute("data-tn-mode", scope.mode)
  node.className = scope.className
  node.style.colorScheme = scope.mode

  const nextVars = scope.inlineStyle ?? {}
  for (const prevKey of appliedVarKeys) {
    if (!(prevKey in nextVars)) {
      node.style.removeProperty(prevKey)
      appliedVarKeys.delete(prevKey)
    }
  }
  for (const [key, value] of Object.entries(nextVars)) {
    node.style.setProperty(key, value)
    appliedVarKeys.add(key)
  }
}

export function ThemeScopeProvider({
  scope,
  mountPortalHost = true,
  children,
}: {
  scope: ResolvedThemeScope | null
  mountPortalHost?: boolean
  children: ReactNode
}) {
  const parent = useContext(ThemeScopeContext)
  const hydratedScope = useHydratedThemeScope(scope)
  const effectiveScope = hydratedScope ?? parent.scope
  const ownScopeId = hydratedScope?.scopeId ?? null
  const reuseParentPortalHost = Boolean(
    ownScopeId && parent.scope?.scopeId === ownScopeId && parent.portalContainer,
  )
  const portalHost = useMemo<HTMLDivElement | null>(() => {
    if (!mountPortalHost || reuseParentPortalHost || typeof document === "undefined") return null
    return document.createElement("div")
  }, [mountPortalHost, reuseParentPortalHost])

  useLayoutEffect(() => {
    if (!portalHost || typeof document === "undefined") return
    if (!portalHost.isConnected) {
      document.body.appendChild(portalHost)
    }
    return () => {
      portalHost.remove()
    }
  }, [portalHost])

  useLayoutEffect(() => {
    if (!portalHost) return
    if (!effectiveScope) {
      clearPortalHostNode(portalHost)
      return
    }
    const appliedVarKeys = new Set<string>()
    for (let i = 0; i < portalHost.style.length; i += 1) {
      const prop = portalHost.style.item(i)
      if (prop.startsWith("--")) appliedVarKeys.add(prop)
    }
    syncPortalHostNode(portalHost, effectiveScope, appliedVarKeys, ownScopeId)
  }, [effectiveScope, ownScopeId, portalHost])

  const value = useMemo<ThemeScopeContextValue>(
    () => ({
      scope: effectiveScope,
      portalContainer: mountPortalHost
        ? (portalHost ?? parent.portalContainer)
        : parent.portalContainer,
    }),
    [effectiveScope, mountPortalHost, parent.portalContainer, portalHost],
  )

  return (
    <ThemeScopeContext.Provider value={value}>
      <PortalContainerScopeProvider scopeHost={value.portalContainer}>
        {children}
      </PortalContainerScopeProvider>
    </ThemeScopeContext.Provider>
  )
}

export interface ActiveThemeScope {
  readonly scopeId: string
  readonly packId: AnyThemePackId
  readonly mode: ThemeMode
  readonly isDark: boolean
  readonly revisionKey: string
  readonly portalContainer: HTMLElement | null
  readonly isScoped: boolean
  readonly degradedToAccentOnly: boolean
  readonly sourcePackId?: AnyThemePackId
  readonly scope: ResolvedThemeScope | null
}

export function useThemeScope(): ActiveThemeScope {
  const ctx = useContext(ThemeScopeContext)
  const { activePackId, effectiveMode } = useThemePack()
  const personal = usePersonalAppearance()
  const { resolvedTheme } = useTheme()

  return useMemo<ActiveThemeScope>(() => {
    if (ctx.scope) {
      return {
        scopeId: ctx.scope.scopeId,
        packId: ctx.scope.packId,
        mode: ctx.scope.mode,
        isDark: ctx.scope.mode === "dark",
        revisionKey: ctx.scope.revisionKey,
        portalContainer: ctx.portalContainer,
        isScoped: true,
        degradedToAccentOnly: Boolean(ctx.scope.degradedToAccentOnly),
        ...(ctx.scope.sourcePackId ? { sourcePackId: ctx.scope.sourcePackId } : {}),
        scope: ctx.scope,
      }
    }
    const mode: ThemeMode = resolvedTheme === "dark" || resolvedTheme === "light"
      ? resolvedTheme
      : effectiveMode
    return {
      scopeId: "root",
      packId: activePackId,
      mode,
      isDark: mode === "dark",
      revisionKey: `root:${activePackId}:${mode}:${personal.stylePack}:${personal.preset}`,
      portalContainer: ctx.portalContainer,
      isScoped: false,
      degradedToAccentOnly: false,
      scope: null,
    }
  }, [activePackId, ctx.portalContainer, ctx.scope, effectiveMode, personal.preset, personal.stylePack, resolvedTheme])
}

export { usePortalContainer }

const MAX_VERIFIED_SIDEBAR_SEAM_CACHE_SIZE = 32
const verifiedSidebarSeamColors = new Map<string, { sidebarBg: string; edgeColor: string }>()
let sidebarSeamCacheEpoch = -1

function setStyleVar(style: CSSStyleDeclaration, name: string, value: string): void {
  if (value) {
    if (style.getPropertyValue(name) !== value) style.setProperty(name, value)
  } else if (style.getPropertyValue(name)) {
    style.removeProperty(name)
  }
}

export function useSyncShellActiveSidebarSeam({
  shellRootRef,
  surfaceRef,
  active,
  revisionKey,
}: {
  shellRootRef: RefObject<HTMLElement | null>
  surfaceRef: RefObject<HTMLElement | null>
  active: boolean
  revisionKey: string
}) {
  useLayoutEffect(() => {
    const shellRoot = shellRootRef.current
    if (!shellRoot) return
    if (!active) {
      setStyleVar(shellRoot.style, "--shell-active-sidebar-bg", "")
      setStyleVar(shellRoot.style, "--shell-active-sidebar-edge", "")
      return
    }
    const surface = surfaceRef.current
    if (!surface) return
    const epoch = getThemeColorCacheEpoch()
    if (sidebarSeamCacheEpoch !== epoch) {
      verifiedSidebarSeamColors.clear()
      sidebarSeamCacheEpoch = epoch
    }
    let entry = isThemeViewTransitionActive() ? verifiedSidebarSeamColors.get(revisionKey) : undefined
    if (!entry) {
      const computed = getComputedStyle(surface)
      const sidebarBg = computed.getPropertyValue("--sidebar").trim()
      const edgeColor = computed.getPropertyValue("--shell-edge-color").trim()
        || computed.getPropertyValue("--border").trim()
      entry = { sidebarBg, edgeColor }
      if (sidebarBg || edgeColor) {
        if (verifiedSidebarSeamColors.size >= MAX_VERIFIED_SIDEBAR_SEAM_CACHE_SIZE) {
          verifiedSidebarSeamColors.clear()
        }
        verifiedSidebarSeamColors.set(revisionKey, entry)
      }
    }
    setStyleVar(shellRoot.style, "--shell-active-sidebar-bg", entry.sidebarBg)
    setStyleVar(shellRoot.style, "--shell-active-sidebar-edge", entry.edgeColor)
  }, [active, revisionKey, shellRootRef, surfaceRef])

  useLayoutEffect(() => () => {
    const shellRoot = shellRootRef.current
    if (!shellRoot) return
    shellRoot.style.removeProperty("--shell-active-sidebar-bg")
    shellRoot.style.removeProperty("--shell-active-sidebar-edge")
  }, [shellRootRef])
}
