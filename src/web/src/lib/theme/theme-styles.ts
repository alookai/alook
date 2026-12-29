"use client"

import type { ThemePackId } from "./registry-core"
import {
  getLoadedThemePackBundle,
  isThemePackLoaded,
  registerLoadedThemePack,
  type ThemePackRuntimeBundle,
} from "./pack-registry-runtime"

export {
  DEFAULT_THEME_PACK_BODY_CLASS,
  getLoadedThemePackBodyClass,
  getLoadedThemePackBodyClasses,
  getLoadedThemePackBundle,
  getLoadedThemePackDecorations,
  getThemePackLoadVersion,
  isThemePackLoaded,
  subscribeThemePackLoads,
  type ThemePackDecorations,
  type ThemePackRuntimeBundle,
} from "./pack-registry-runtime"

type LazyPackLoader = () => Promise<{ default: ThemePackRuntimeBundle }>

/**
 * Client-only dynamic loaders for non-default server theme packs.
 * Kept strictly behind `"use client"` so Server Components never hoist optional
 * pack CSS into initial route `<link rel="stylesheet">` manifests.
 */
const LAZY_PACK_LOADERS: Partial<Record<ThemePackId, LazyPackLoader>> = {
  studio: () => import("./packs/studio"),
  forest: () => import("./packs/forest"),
  terminal: () => import("./packs/terminal"),
  nordic: () => import("./packs/nordic"),
  terracotta: () => import("./packs/terracotta"),
  shipmas: () => import("./packs/shipmas"),
  "ai-builders": () => import("./packs/ai-builders"),
  "ai-agents-berlin": () => import("./packs/ai-agents-berlin"),
  "sf-build-night": () => import("./packs/sf-build-night"),
}

const inFlightLoads = new Map<ThemePackId, Promise<ThemePackRuntimeBundle | null>>()

export function ensureThemePackLoaded(packId: ThemePackId): Promise<ThemePackRuntimeBundle | null> {
  const existing = getLoadedThemePackBundle(packId)
  if (existing) return Promise.resolve(existing)

  const inFlight = inFlightLoads.get(packId)
  if (inFlight) return inFlight

  const loader = LAZY_PACK_LOADERS[packId]
  if (!loader) return Promise.resolve(null)

  const promise = loader()
    .then((mod) => registerLoadedThemePack(packId, mod.default))
    .catch((error) => {
      console.error(`[theme] Failed to load theme pack "${packId}"`, error)
      return null
    })
    .finally(() => {
      inFlightLoads.delete(packId)
    })

  inFlightLoads.set(packId, promise)
  return promise
}

export function preloadThemePack(packId: ThemePackId): void {
  if (isThemePackLoaded(packId) || inFlightLoads.has(packId)) return
  void ensureThemePackLoaded(packId)
}
