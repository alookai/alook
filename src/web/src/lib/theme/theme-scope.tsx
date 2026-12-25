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
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  getThemePack,
  packSupportsMode,
  resolveEffectiveMode,
  resolveThemePackId,
  type ThemeMode,
  type ThemePackId,
} from "./registry"
import { useThemePack } from "./theme-context"
import {
  PortalContainerScopeProvider,
  usePortalContainer,
} from "./portal-container"
import {
  THEME_PORTAL_HOST_ATTR,
  THEME_SCOPE_MODE_ATTR,
  compilePaletteInlineStyle,
  compileServerThemeConfig,
  createThemeScope,
  type ResolvedThemeScope,
} from "./pack-contract"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { useEnsureThemePack, useThemePackLoadVersion } from "@/hooks/use-theme-pack-assets"

const SERVER_THEME_MODE_OVERRIDES_STORAGE_KEY = "alook-server-theme-mode-overrides"
const SERVER_THEME_OPT_OUTS_STORAGE_KEY = "alook-server-theme-opt-outs"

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

export function resolveServerThemePackId(serverThemeRaw: string | null | undefined): ThemePackId {
  const parsed = parseServerThemeConfig(serverThemeRaw)
  return resolveThemePackId(parsed?.pack)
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

export function resolveServerThemeScope({
  serverId,
  serverThemeRaw,
  userModeOverride,
  userOptedOut = false,
  allowPolarityFlip = false,
  shellPackId,
  shellMode,
}: {
  serverId: string
  serverThemeRaw: string | null | undefined
  userModeOverride?: ServerThemeMode | null
  userOptedOut?: boolean
  allowPolarityFlip?: boolean
  shellPackId: ThemePackId
  shellMode: ThemeMode
}): ResolvedThemeScope {
  if (userOptedOut) {
    return createThemeScope({
      scopeId: `server:${serverId}`,
      packId: shellPackId,
      mode: shellMode,
      degradedToAccentOnly: false,
    })
  }
  const parsed = parseServerThemeConfig(serverThemeRaw)
  const packId = parsed ? resolveThemePackId(parsed.pack) : shellPackId
  const pack = getThemePack(packId)
  if (
    parsed
    && !allowPolarityFlip
    && shellMode === "light"
    && !packSupportsMode(pack, "light")
    && userModeOverride !== "dark"
  ) {
    const explicitPalette = resolveServerThemePaletteInput(parsed, "light")
    const fallbackInput = explicitPalette ?? {
      accent: pack.lightFallbackAccent ?? "#3d67a8",
      ...(pack.lightFallbackSurfaceTint !== undefined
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
      inlineStyle,
      degradedToAccentOnly: true,
      sourcePackId: pack.id,
    })
  }
  const requestedMode: ServerThemeMode =
    userModeOverride === "light" || userModeOverride === "dark"
      ? userModeOverride
      : parsed?.mode ?? "inherit"
  const effectiveMode = resolveEffectiveMode(
    pack,
    requestedMode === "inherit" ? shellMode : requestedMode,
    shellMode,
  )
  const inlineStyle = compileServerThemeConfig(parsed, effectiveMode)
  return createThemeScope({
    scopeId: `server:${serverId}`,
    packId,
    mode: effectiveMode,
    inlineStyle,
    degradedToAccentOnly: false,
  })
}

export function useHydratedThemeScope(
  scope: ResolvedThemeScope | null,
): ResolvedThemeScope | null {
  const bundle = useEnsureThemePack(scope?.packId)
  return useMemo(() => {
    if (!scope) return null
    const nextClassName = bundle?.bodyClass ?? scope.className
    if (nextClassName === scope.className && (!bundle || !scope.revisionKey.includes(":loading:"))) {
      return scope
    }
    const baseStyle = scope.inlineStyle ? { ...scope.inlineStyle } : undefined
    if (bundle && scope.revisionKey.includes(":loading:") && baseStyle) {
      const startupBg = getThemePack(scope.packId).startupBackground[scope.mode]
      if (baseStyle["--background"] === startupBg) delete baseStyle["--background"]
      if (baseStyle["--sidebar"] === startupBg) delete baseStyle["--sidebar"]
    }
    return createThemeScope({
      scopeId: scope.scopeId,
      packId: scope.packId,
      mode: scope.mode,
      inlineStyle: baseStyle && Object.keys(baseStyle).length > 0 ? baseStyle : undefined,
      degradedToAccentOnly: scope.degradedToAccentOnly,
      sourcePackId: scope.sourcePackId,
    })
  }, [bundle, scope])
}

export function useServerThemeScope(
  serverId: string | null | undefined,
  serverThemeRaw?: string | null,
): ResolvedThemeScope | null {
  const { activePackId, effectiveMode } = useThemePack()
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
      shellPackId: activePackId,
      shellMode: effectiveMode,
    })
    if (
      scope.packId === activePackId
      && scope.mode === effectiveMode
      && !scope.inlineStyle
      && !scope.degradedToAccentOnly
    ) {
      return null
    }
    return scope
  }, [activePackId, effectiveMode, modeOverrides, optOuts, packLoadVersion, querySearch, serverId, serverThemeRaw])
  return useHydratedThemeScope(resolved)
}

export function useShellThemeScope(): ResolvedThemeScope {
  const { activePackId, effectiveMode } = useThemePack()
  const packLoadVersion = useThemePackLoadVersion()
  const resolved = useMemo(() => {
    void packLoadVersion
    return createThemeScope({
      scopeId: "shell",
      packId: activePackId,
      mode: effectiveMode,
    })
  }, [activePackId, effectiveMode, packLoadVersion])
  return useHydratedThemeScope(resolved)!
}

interface ThemeScopeContextValue {
  scope: ResolvedThemeScope | null
  portalContainer: HTMLElement | null
}

const ThemeScopeContext = createContext<ThemeScopeContextValue>({
  scope: null,
  portalContainer: null,
})

function syncPortalHostNode(node: HTMLDivElement, scope: ResolvedThemeScope, appliedVarKeys: Set<string>) {
  node.setAttribute(THEME_PORTAL_HOST_ATTR, scope.scopeId)
  node.setAttribute(THEME_PACK_ATTR, scope.packId)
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
  const scopeId = hydratedScope?.scopeId ?? null
  const reuseParentPortalHost = Boolean(
    scopeId && parent.scope?.scopeId === scopeId && parent.portalContainer,
  )
  const portalHost = useMemo<HTMLDivElement | null>(() => {
    if (!scopeId || !mountPortalHost || reuseParentPortalHost || typeof document === "undefined") return null
    return document.createElement("div")
  }, [mountPortalHost, reuseParentPortalHost, scopeId])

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
    if (!hydratedScope || !portalHost) return
    const appliedVarKeys = new Set<string>()
    for (let i = 0; i < portalHost.style.length; i += 1) {
      const prop = portalHost.style.item(i)
      if (prop.startsWith("--")) appliedVarKeys.add(prop)
    }
    syncPortalHostNode(portalHost, hydratedScope, appliedVarKeys)
  }, [hydratedScope, portalHost])

  const value = useMemo<ThemeScopeContextValue>(
    () => ({
      scope: hydratedScope ?? parent.scope,
      portalContainer: hydratedScope
        ? (mountPortalHost ? (portalHost ?? parent.portalContainer) : parent.portalContainer)
        : parent.portalContainer,
    }),
    [hydratedScope, mountPortalHost, parent.portalContainer, parent.scope, portalHost],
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
  readonly packId: ThemePackId
  readonly mode: ThemeMode
  readonly isDark: boolean
  readonly revisionKey: string
  readonly portalContainer: HTMLElement | null
  readonly isScoped: boolean
  readonly degradedToAccentOnly: boolean
  readonly sourcePackId?: ThemePackId
  readonly scope: ResolvedThemeScope | null
}

export function useThemeScope(): ActiveThemeScope {
  const ctx = useContext(ThemeScopeContext)
  const { activePackId, effectiveMode } = useThemePack()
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
      revisionKey: `root:${activePackId}:${mode}`,
      portalContainer: ctx.portalContainer,
      isScoped: false,
      degradedToAccentOnly: false,
      scope: null,
    }
  }, [activePackId, ctx.portalContainer, ctx.scope, effectiveMode, resolvedTheme])
}

export { usePortalContainer }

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
      shellRoot.style.removeProperty("--shell-active-sidebar-bg")
      shellRoot.style.removeProperty("--shell-active-sidebar-edge")
      return
    }
    const surface = surfaceRef.current
    if (!surface) return
    const computed = getComputedStyle(surface)
    const sidebarBg = computed.getPropertyValue("--sidebar").trim()
    const edgeColor = computed.getPropertyValue("--shell-edge-color").trim()
      || computed.getPropertyValue("--border").trim()
    if (sidebarBg) shellRoot.style.setProperty("--shell-active-sidebar-bg", sidebarBg)
    else shellRoot.style.removeProperty("--shell-active-sidebar-bg")
    if (edgeColor) shellRoot.style.setProperty("--shell-active-sidebar-edge", edgeColor)
    else shellRoot.style.removeProperty("--shell-active-sidebar-edge")
    return () => {
      shellRoot.style.removeProperty("--shell-active-sidebar-bg")
      shellRoot.style.removeProperty("--shell-active-sidebar-edge")
    }
  }, [active, revisionKey, shellRootRef, surfaceRef])
}
