import type { ComponentType } from "react"
import technostalgia from "@/components/brand/technostalgia"
import { DEFAULT_THEME_PACK_ID, type ThemeMode, type ThemePackId } from "./registry-core"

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
 * Pure universal runtime store for loaded theme packs.
 * Deliberately contains ZERO imports of non-default packs so Server Components
 * (e.g. `demo/page.tsx`, `pack-contract.ts`) never pull optional pack CSS into
 * SSR route manifests.
 */
export const DEFAULT_THEME_PACK_BODY_CLASS = technostalgia.theme

const loadedBundles = new Map<ThemePackId, ThemePackRuntimeBundle>([
  [
    DEFAULT_THEME_PACK_ID,
    {
      bodyClass: DEFAULT_THEME_PACK_BODY_CLASS,
      decorations: null,
    },
  ],
])

const packLoadListeners = new Set<() => void>()
let packLoadVersion = 0

function emitPackLoad() {
  packLoadVersion += 1
  for (const listener of packLoadListeners) {
    listener()
  }
}

export function registerLoadedThemePack(
  packId: ThemePackId,
  bundle: ThemePackRuntimeBundle,
): ThemePackRuntimeBundle {
  loadedBundles.set(packId, bundle)
  emitPackLoad()
  return bundle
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

export function isThemePackLoaded(packId: ThemePackId): boolean {
  return loadedBundles.has(packId)
}

export function getLoadedThemePackBundle(packId: ThemePackId): ThemePackRuntimeBundle | null {
  return loadedBundles.get(packId) ?? null
}

export function getLoadedThemePackBodyClass(packId: ThemePackId): string {
  return loadedBundles.get(packId)?.bodyClass ?? ""
}

export function getLoadedThemePackDecorations(packId: ThemePackId): ThemePackDecorations | null {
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
