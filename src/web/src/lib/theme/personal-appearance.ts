"use client"

import { useSyncExternalStore } from "react"
import { THEME_PACK_CHANGE_EVENT } from "./registry"
import {
  CLEAN_WARM_STARTUP_BACKGROUND,
  DEFAULT_PERSONAL_PRESET_ID,
  DEFAULT_PERSONAL_STYLE_PACK,
  PERSONAL_APPEARANCE_STORAGE_KEY,
  PERSONAL_PRESET_ATTR,
  PERSONAL_STYLE_ATTR,
  THEME_SWITCHING_ATTR,
  type GlobalServerThemePolicy,
  type PersonalPalettePresetId,
  type PersonalStylePack,
} from "./registry-core"

export {
  CLEAN_WARM_STARTUP_BACKGROUND,
  DEFAULT_PERSONAL_PRESET_ID,
  DEFAULT_PERSONAL_STYLE_PACK,
  PERSONAL_APPEARANCE_STORAGE_KEY,
  PERSONAL_PRESET_ATTR,
  PERSONAL_STYLE_ATTR,
  THEME_SWITCHING_ATTR,
  type GlobalServerThemePolicy,
  type PersonalPalettePresetId,
  type PersonalStylePack,
}

export interface PersonalAppearanceCache {
  readonly bg: Readonly<{ light: string; dark: string }>
  readonly vars: Readonly<{
    light: Readonly<Record<string, string>>
    dark: Readonly<Record<string, string>>
  }>
}

export interface PersonalAppearanceState {
  readonly stylePack: PersonalStylePack
  readonly preset: PersonalPalettePresetId
  readonly serverPolicy: GlobalServerThemePolicy
  readonly cache?: PersonalAppearanceCache
}

const DEFAULT_GLOBAL_SERVER_THEME_POLICY: GlobalServerThemePolicy = "follow"

/**
 * Global Server themes UI is currently hidden in Appearance settings; always resolve
 * live runtime callers to "follow" so previously stored "personal-only" / "accent-only"
 * localStorage values never trap users while keeping the policy engine intact.
 */
export function resolveRuntimeGlobalServerThemePolicy(
  _storedPolicy?: GlobalServerThemePolicy,
): GlobalServerThemePolicy {
  return DEFAULT_GLOBAL_SERVER_THEME_POLICY
}

const VALID_STYLES = new Set<PersonalStylePack>(["technostalgia", "clean-warm"])
const VALID_PRESETS = new Set<PersonalPalettePresetId>([
  "cobalt",
  "terracotta",
  "matcha",
  "amber",
  "slate",
  "plum",
])
const VALID_POLICIES = new Set<GlobalServerThemePolicy>(["follow", "accent-only", "personal-only"])
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const SAFE_CSS_VAR_RE = /^--[a-z0-9-]+$/
const BLOCKED_BOOTSTRAP_VARS = new Set<string>([
  "--destructive",
  "--destructive-foreground",
  "--warning",
  "--approval-pass",
  "--status-online",
  "--status-offline",
  "--apple-signin",
  "--apple-signin-foreground",
  "--inbox-unread",
])

const DEFAULT_PERSONAL_APPEARANCE: PersonalAppearanceState = {
  stylePack: DEFAULT_PERSONAL_STYLE_PACK,
  preset: DEFAULT_PERSONAL_PRESET_ID,
  serverPolicy: DEFAULT_GLOBAL_SERVER_THEME_POLICY,
}

const CACHE_UNSET = Symbol("unset")
const listeners = new Set<() => void>()
let cachedRaw: string | null | typeof CACHE_UNSET = CACHE_UNSET
let cachedState: PersonalAppearanceState = DEFAULT_PERSONAL_APPEARANCE
let switchGuardRaf1: number | null = null
let switchGuardRaf2: number | null = null

function emitChange() {
  for (const listener of listeners) listener()
}

function sanitizeVarMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (
      SAFE_CSS_VAR_RE.test(key)
      && !BLOCKED_BOOTSTRAP_VARS.has(key)
      && typeof value === "string"
      && value.length > 0
      && value.length <= 64
      && !/[;{}<>]/.test(value)
    ) {
      out[key] = value
    }
  }
  return out
}

function parseCache(raw: unknown): PersonalAppearanceCache | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const bgRaw = record.bg
  if (!bgRaw || typeof bgRaw !== "object" || Array.isArray(bgRaw)) return undefined
  const bgObj = bgRaw as Record<string, unknown>
  if (typeof bgObj.light !== "string" || !HEX_COLOR_RE.test(bgObj.light)) return undefined
  if (typeof bgObj.dark !== "string" || !HEX_COLOR_RE.test(bgObj.dark)) return undefined
  const varsRaw = record.vars
  const varsObj = varsRaw && typeof varsRaw === "object" && !Array.isArray(varsRaw)
    ? (varsRaw as Record<string, unknown>)
    : {}
  return {
    bg: { light: bgObj.light, dark: bgObj.dark },
    vars: {
      light: sanitizeVarMap(varsObj.light),
      dark: sanitizeVarMap(varsObj.dark),
    },
  }
}

function parsePersonalAppearanceRaw(raw: string | null | undefined): PersonalAppearanceState {
  if (!raw) return DEFAULT_PERSONAL_APPEARANCE
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return DEFAULT_PERSONAL_APPEARANCE
    }
    const obj = parsed as Record<string, unknown>
    const stylePack = typeof obj.stylePack === "string" && VALID_STYLES.has(obj.stylePack as PersonalStylePack)
      ? (obj.stylePack as PersonalStylePack)
      : DEFAULT_PERSONAL_STYLE_PACK
    const preset = typeof obj.preset === "string" && VALID_PRESETS.has(obj.preset as PersonalPalettePresetId)
      ? (obj.preset as PersonalPalettePresetId)
      : DEFAULT_PERSONAL_PRESET_ID
    const serverPolicy = typeof obj.serverPolicy === "string" && VALID_POLICIES.has(obj.serverPolicy as GlobalServerThemePolicy)
      ? (obj.serverPolicy as GlobalServerThemePolicy)
      : DEFAULT_GLOBAL_SERVER_THEME_POLICY
    const cache = parseCache(obj.cache)
    return cache
      ? { stylePack, preset, serverPolicy, cache }
      : { stylePack, preset, serverPolicy }
  } catch {
    return DEFAULT_PERSONAL_APPEARANCE
  }
}

export function readPersonalAppearance(): PersonalAppearanceState {
  if (typeof window === "undefined") return DEFAULT_PERSONAL_APPEARANCE
  try {
    const raw = window.localStorage.getItem(PERSONAL_APPEARANCE_STORAGE_KEY)
    if (raw === cachedRaw) return cachedState
    cachedRaw = raw
    cachedState = parsePersonalAppearanceRaw(raw)
    return cachedState
  } catch {
    return DEFAULT_PERSONAL_APPEARANCE
  }
}

function readServerPersonalAppearance(): PersonalAppearanceState {
  return DEFAULT_PERSONAL_APPEARANCE
}

function subscribePersonalAppearance(listener: () => void) {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PERSONAL_APPEARANCE_STORAGE_KEY) {
      cachedRaw = CACHE_UNSET
      listener()
    }
  }
  window.addEventListener("storage", onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener("storage", onStorage)
  }
}

export function triggerThemeSwitchTransitionGuard(): void {
  if (typeof document === "undefined" || typeof window === "undefined") return
  const root = document.documentElement
  root.setAttribute(THEME_SWITCHING_ATTR, "true")
  if (switchGuardRaf1 !== null) window.cancelAnimationFrame(switchGuardRaf1)
  if (switchGuardRaf2 !== null) window.cancelAnimationFrame(switchGuardRaf2)
  switchGuardRaf1 = window.requestAnimationFrame(() => {
    switchGuardRaf1 = null
    switchGuardRaf2 = window.requestAnimationFrame(() => {
      switchGuardRaf2 = null
      root.removeAttribute(THEME_SWITCHING_ATTR)
    })
  })
}

export function writePersonalAppearance(
  next: PersonalAppearanceState,
  options?: { suppressTransition?: boolean },
): void {
  const isDefault =
    next.stylePack === DEFAULT_PERSONAL_STYLE_PACK
    && next.preset === DEFAULT_PERSONAL_PRESET_ID
    && next.serverPolicy === DEFAULT_GLOBAL_SERVER_THEME_POLICY
    && !next.cache
  if (options?.suppressTransition) {
    triggerThemeSwitchTransitionGuard()
  }
  try {
    if (isDefault) {
      window.localStorage.removeItem(PERSONAL_APPEARANCE_STORAGE_KEY)
      cachedRaw = null
      cachedState = DEFAULT_PERSONAL_APPEARANCE
    } else {
      const serialized = JSON.stringify(next)
      window.localStorage.setItem(PERSONAL_APPEARANCE_STORAGE_KEY, serialized)
      cachedRaw = serialized
      cachedState = next
    }
  } catch {
    cachedRaw = CACHE_UNSET
    cachedState = next
  }
  emitChange()
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(THEME_PACK_CHANGE_EVENT, {
        detail: {
          stylePack: next.stylePack,
          preset: next.preset,
          serverPolicy: next.serverPolicy,
        },
      }),
    )
  }
}

export function resetPersonalAppearanceCacheForTest(): void {
  cachedRaw = CACHE_UNSET
  cachedState = DEFAULT_PERSONAL_APPEARANCE
  if (typeof document !== "undefined") {
    document.documentElement.removeAttribute(THEME_SWITCHING_ATTR)
  }
}

export function usePersonalAppearance(): PersonalAppearanceState {
  return useSyncExternalStore(
    subscribePersonalAppearance,
    readPersonalAppearance,
    readServerPersonalAppearance,
  )
}
