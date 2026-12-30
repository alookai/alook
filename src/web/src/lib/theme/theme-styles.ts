"use client"

import { DEFAULT_THEME_PACK_ID } from "./registry-core"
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

/**
 * Client-only dynamic loaders for non-default server theme packs.
 * Kept strictly behind `"use client"` and zero-`./registry` so Server Components
 * and `/c` Wave 1 never hoist optional pack CSS or swatches into initial manifests.
 * Uses an explicit switch (no dynamic property dispatch) so static analysis can
 * verify every dynamic import target is a literal built-in pack module.
 */
function loadBuiltinThemePackModule(
  packId: string,
): Promise<{ default: ThemePackRuntimeBundle }> | null {
  switch (packId) {
    case "studio":
      return import("./packs/studio")
    case "forest":
      return import("./packs/forest")
    case "terminal":
      return import("./packs/terminal")
    case "nordic":
      return import("./packs/nordic")
    case "terracotta":
      return import("./packs/terracotta")
    case "festive-lights":
      return import("./packs/festive-lights")
    case "ai-builders":
      return import("./packs/ai-builders")
    case "ai-agents-berlin":
      return import("./packs/ai-agents-berlin")
    case "sf-build-night":
      return import("./packs/sf-build-night")
    default:
      return null
  }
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
  const bundle = registerLoadedThemePack(packId, { bodyClass: "", decorations })
  if (existingEntry) {
    void import("./partner-theme-catalog").then((mod) => mod.revalidatePartnerThemePack(packId))
  }
  return bundle
}

export function ensureThemePackLoaded(packId: string): Promise<ThemePackRuntimeBundle | null> {
  const existing = getLoadedThemePackBundle(packId)
  if (existing) return Promise.resolve(existing)

  const inFlight = inFlightLoads.get(packId)
  if (inFlight) return inFlight

  const builtinImport = loadBuiltinThemePackModule(packId)
  const promise = (builtinImport
    ? builtinImport.then((mod) => registerLoadedThemePack(packId, mod.default))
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
