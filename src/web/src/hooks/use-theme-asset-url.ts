"use client"

import { useEffect, useState } from "react"
import { R2_RASTER_ASSET_KEY_RE } from "@alook/shared/partner-theme-pack"
import { mediaCache } from "@/lib/media-cache"

function toThemeAssetUrl(assetKey: string | undefined): string | null {
  if (!assetKey || !R2_RASTER_ASSET_KEY_RE.test(assetKey)) return null
  return `/api/public/theme-packs/assets/${assetKey}`
}

/**
 * Resolves a validated partner theme raster asset through the shared media-cache
 * (`theme-assets` category) while holding a blob URL lease until unmount or switch.
 * Falls back directly to the public HTTP URL only when IDB/blob caching is unavailable.
 */
export function useThemeAssetUrl(assetKey: string | undefined): string | null {
  const rawUrl = toThemeAssetUrl(assetKey)
  const [resolved, setResolved] = useState<{ rawUrl: string | null; src: string | null }>(() => ({
    rawUrl,
    src: rawUrl && typeof window !== "undefined" ? mediaCache.peekThemeAssetUrl(rawUrl) : null,
  }))

  const activeSrc =
    resolved.rawUrl === rawUrl
      ? resolved.src
      : rawUrl && typeof window !== "undefined"
        ? mediaCache.peekThemeAssetUrl(rawUrl)
        : null

  useEffect(() => {
    if (!rawUrl) return
    if (mediaCache.peekThemeAssetUrl(rawUrl)) return
    let cancelled = false
    void mediaCache.resolveThemeAssetUrl(rawUrl).then((blobUrl) => {
      if (cancelled) return
      setResolved({ rawUrl, src: blobUrl ?? rawUrl })
    })
    return () => {
      cancelled = true
    }
  }, [rawUrl])

  useEffect(() => {
    if (!activeSrc || !activeSrc.startsWith("blob:")) return
    return mediaCache.retainUrl(activeSrc)
  }, [activeSrc])

  return activeSrc
}
