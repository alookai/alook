import type { ComponentType } from "react"
import type { PartnerThemeCatalogEntry } from "@alook/shared/partner-theme-pack"
import technostalgia from "@/components/brand/technostalgia"
import { DEFAULT_THEME_PACK_ID, type ThemeMode } from "./registry-core"

interface ThemePackBackdropProps {
  mode: ThemeMode
}

export interface ThemePackDecorations {
  readonly sidebarBackdrop?: ComponentType<ThemePackBackdropProps>
  readonly sidebarFooter?: ComponentType<ThemePackBackdropProps>
  readonly mainBackdrop?: ComponentType<ThemePackBackdropProps>
  readonly conversationBackdrop?: ComponentType<ThemePackBackdropProps>
  readonly inviteBackdrop?: ComponentType<ThemePackBackdropProps>
}

export interface ThemePackRuntimeBundle {
  readonly bodyClass: string
  readonly decorations: ThemePackDecorations | null
}

/**
 * Pure universal runtime store for loaded theme packs (built-in + dynamic DB partner packs).
 * Deliberately contains ZERO imports of non-default packs, `./registry`, or Zod so Server Components,
 * `/`, and `/c` Wave 1 never pull optional pack CSS, swatches, or Zod into initial route bundles.
 */
export const DEFAULT_THEME_PACK_BODY_CLASS = technostalgia.theme

const loadedBundles = new Map<string, ThemePackRuntimeBundle>([
  [
    DEFAULT_THEME_PACK_ID,
    {
      bodyClass: DEFAULT_THEME_PACK_BODY_CLASS,
      decorations: null,
    },
  ],
])

const dynamicPartnerPacks = new Map<string, PartnerThemeCatalogEntry>()

const packLoadListeners = new Set<() => void>()
let packLoadVersion = 0

function emitPackLoad() {
  packLoadVersion += 1
  for (const listener of packLoadListeners) {
    listener()
  }
}

export function registerLoadedThemePack(
  packId: string,
  bundle: ThemePackRuntimeBundle,
): ThemePackRuntimeBundle {
  loadedBundles.set(packId, bundle)
  emitPackLoad()
  return bundle
}

export function registerPartnerThemePacks(
  entries: readonly PartnerThemeCatalogEntry[],
): void {
  let changed = false
  for (const entry of entries) {
    const prev = dynamicPartnerPacks.get(entry.id)
    if (
      !prev
      || prev.version !== entry.version
      || prev.updatedAt !== entry.updatedAt
      || prev.status !== entry.status
    ) {
      dynamicPartnerPacks.set(entry.id, entry)
      changed = true
    }
  }
  if (changed) emitPackLoad()
}

export function getDynamicPartnerThemePack(
  packId: string | null | undefined,
): PartnerThemeCatalogEntry | null {
  if (!packId) return null
  return dynamicPartnerPacks.get(packId) ?? null
}

export function listDynamicPartnerThemePacks(): readonly PartnerThemeCatalogEntry[] {
  return Array.from(dynamicPartnerPacks.values()).sort(
    (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id),
  )
}

export function removeDynamicPartnerThemePack(packId: string): boolean {
  const removedPack = dynamicPartnerPacks.delete(packId)
  const removedBundle = packId !== DEFAULT_THEME_PACK_ID && loadedBundles.delete(packId)
  if (removedPack || removedBundle) {
    emitPackLoad()
    return true
  }
  return false
}

export function clearDynamicPartnerThemeRuntime(): void {
  const hadDynamic = dynamicPartnerPacks.size > 0
  for (const id of dynamicPartnerPacks.keys()) {
    if (id !== DEFAULT_THEME_PACK_ID) loadedBundles.delete(id)
  }
  dynamicPartnerPacks.clear()
  if (hadDynamic) emitPackLoad()
}

export function subscribeThemePackLoads(listener: () => void): () => void {
  packLoadListeners.add(listener)
  return () => {
    packLoadListeners.delete(listener)
  }
}

export function getThemePackLoadVersion(): number {
  return packLoadVersion
}

export function isThemePackLoaded(packId: string): boolean {
  return loadedBundles.has(packId)
}

export function getLoadedThemePackBundle(packId: string): ThemePackRuntimeBundle | null {
  return loadedBundles.get(packId) ?? null
}

export function getLoadedThemePackBodyClass(packId: string): string {
  return loadedBundles.get(packId)?.bodyClass ?? ""
}

export function getLoadedThemePackDecorations(packId: string): ThemePackDecorations | null {
  return loadedBundles.get(packId)?.decorations ?? null
}

export function getLoadedThemePackBodyClasses(): readonly string[] {
  const classes = new Set<string>()
  for (const bundle of loadedBundles.values()) {
    if (bundle.bodyClass) classes.add(bundle.bodyClass)
  }
  return Array.from(classes)
}

export type ThemeInteractionEvent = {
  readonly type: "message_sent"
  readonly text: string
}

const themeInteractionListeners = new Set<(event: ThemeInteractionEvent) => void>()

export function emitThemeInteraction(event: ThemeInteractionEvent): void {
  for (const listener of themeInteractionListeners) {
    listener(event)
  }
}

export function subscribeThemeInteraction(
  listener: (event: ThemeInteractionEvent) => void,
): () => void {
  themeInteractionListeners.add(listener)
  return () => {
    themeInteractionListeners.delete(listener)
  }
}
