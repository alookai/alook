"use client"

import { createContext, useContext } from "react"

export const ShareImageRenderContext = createContext(false)

export const ShareImagePreparationContext = createContext(false)

export const ShareImageResolvedAssetsContext = createContext<ReadonlyMap<string, string | null> | null>(null)

export function useIsShareImage(): boolean {
  return useContext(ShareImageRenderContext)
}

export type ShareImageSourceProps =
  | {
      src: string
      "data-share-byte-backed"?: "true"
      "data-share-identity-fallback"?: undefined
      "data-share-image-fallback"?: undefined
      srcSet?: undefined
    }
  | {
      "data-share-image-src": string
      src?: undefined
      srcSet?: undefined
      "data-share-byte-backed"?: undefined
      "data-share-identity-fallback"?: undefined
      "data-share-image-fallback"?: undefined
    }
  | {
      src?: undefined
      srcSet?: undefined
      "data-share-byte-backed"?: undefined
      "data-share-identity-fallback": "beam"
      "data-share-image-fallback"?: undefined
    }
  | {
      src?: undefined
      srcSet?: undefined
      "data-share-byte-backed"?: undefined
      "data-share-identity-fallback"?: undefined
      "data-share-image-fallback": "unavailable"
    }

export function lookupResolvedShareAsset(
  assets: ReadonlyMap<string, string | null> | null,
  src: string,
  kind?: "identity" | "content",
): { found: false } | { found: true; value: string | null } {
  if (!assets || !src) return { found: false }
  const keys = [src]
  if (typeof window !== "undefined") {
    try {
      const normalized = new URL(src, window.location.href).href
      if (normalized !== src) keys.push(normalized)
    } catch {
      // keep raw key only
    }
  }
  if (kind) {
    for (const key of keys) {
      const scoped = `${kind}:${key}`
      if (assets.has(scoped)) return { found: true, value: assets.get(scoped) ?? null }
    }
  }
  for (const key of keys) {
    if (assets.has(key)) return { found: true, value: assets.get(key) ?? null }
  }
  return { found: false }
}

export function useShareImageSource(
  src: string,
  kind?: "identity" | "content",
): ShareImageSourceProps {
  const preparing = useContext(ShareImagePreparationContext)
  const resolvedAssets = useContext(ShareImageResolvedAssetsContext)
  if (resolvedAssets) {
    const resolved = lookupResolvedShareAsset(resolvedAssets, src, kind)
    if (resolved.found) {
      if (resolved.value === null) {
        return kind === "identity"
          ? { "data-share-identity-fallback": "beam" }
          : { "data-share-image-fallback": "unavailable" }
      }
      return { src: resolved.value, "data-share-byte-backed": "true", srcSet: undefined }
    }
  }
  return preparing
    ? { "data-share-image-src": src, srcSet: undefined }
    : { src }
}
