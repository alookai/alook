"use client"

import { DEFAULT_THEME_PACK_ID, type ThemePackId } from "./registry-core"
import {
  getDynamicPartnerThemePack,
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
 * Kept strictly behind `"use client"` and zero-`./registry` so Server Components
 * and `/c` Wave 1 never hoist optional pack CSS or swatches into initial manifests.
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

const inFlightLoads = new Map<string, Promise<ThemePackRuntimeBundle | null>>()

async function loadDynamicPartnerPackBundle(
  packId: string,
): Promise<ThemePackRuntimeBundle | null> {
  const existingEntry = getDynamicPartnerThemePack(packId)
  const entry = existingEntry
    ?? await (await import("./partner-theme-catalog")).ensurePartnerThemePackLoaded(packId)
  if (!entry) return null
  const { createDynamicPartnerDecorations } = await import("./packs/dynamic-partner-decorations")
  const decorations = createDynamicPartnerDecorations(entry)
  return registerLoadedThemePack(packId, { bodyClass: "", decorations })
}

export function ensureThemePackLoaded(packId: string): Promise<ThemePackRuntimeBundle | null> {
  const existing = getLoadedThemePackBundle(packId)
  if (existing) return Promise.resolve(existing)

  const inFlight = inFlightLoads.get(packId)
  if (inFlight) return inFlight

  const loader = Object.prototype.hasOwnProperty.call(LAZY_PACK_LOADERS, packId)
    ? LAZY_PACK_LOADERS[packId as ThemePackId]
    : undefined
  const promise = (loader
    ? loader().then((mod) => registerLoadedThemePack(packId, mod.default))
    : packId !== DEFAULT_THEME_PACK_ID
      ? loadDynamicPartnerPackBundle(packId)
      : Promise.resolve(null)
  )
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

export function preloadThemePack(packId: string): void {
  if (isThemePackLoaded(packId) || inFlightLoads.has(packId)) return
  void ensureThemePackLoaded(packId)
}
