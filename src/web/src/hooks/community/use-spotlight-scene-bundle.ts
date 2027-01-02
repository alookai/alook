"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { validateSpotlightSceneBundle } from "@alook/shared/spotlight-scene-bundle"
import type { FeatureSpotlightSlide } from "@alook/shared/feature-spotlight-core"
import { registerFeatureSpotlightSceneResetForTests } from "@/hooks/community/use-feature-spotlight"
import { fetchSpotlightSceneBundle } from "@/lib/community/feature-spotlight-scene-api"

const MAX_CACHED_SCENE_BUNDLES = 32
const sceneBundleCache = new Map<string, string>()
const inflightSceneBundles = new Map<string, Promise<string | null>>()

registerFeatureSpotlightSceneResetForTests(() => {
  sceneBundleCache.clear()
  inflightSceneBundles.clear()
})

function storeCachedSceneBundle(cacheKey: string, html: string): void {
  if (!sceneBundleCache.has(cacheKey) && sceneBundleCache.size >= MAX_CACHED_SCENE_BUNDLES) {
    const oldest = sceneBundleCache.keys().next().value
    if (oldest !== undefined) sceneBundleCache.delete(oldest)
  }
  sceneBundleCache.set(cacheKey, html)
}

function loadCachedSceneBundle(cacheKey: string, url: string): Promise<string | null> {
  const cached = sceneBundleCache.get(cacheKey)
  if (cached !== undefined) return Promise.resolve(cached)
  const existing = inflightSceneBundles.get(cacheKey)
  if (existing) return existing
  const promise = fetchSpotlightSceneBundle(url)
    .then((html) => {
      if (html !== null) storeCachedSceneBundle(cacheKey, html)
      return html
    })
    .finally(() => {
      inflightSceneBundles.delete(cacheKey)
    })
  inflightSceneBundles.set(cacheKey, promise)
  return promise
}

export function useSpotlightSceneBundle({
  open,
  slides,
  activeAssetKey,
  resolveAssetUrl,
  resolveSceneBundle,
}: {
  readonly open: boolean
  readonly slides: readonly FeatureSpotlightSlide[]
  readonly activeAssetKey: string | null
  readonly resolveAssetUrl: (assetKey: string) => string
  readonly resolveSceneBundle?: (assetKey: string) => string | Promise<string | null> | null
}): string | null {
  const syncOverride = useMemo(() => {
    if (!open || !activeAssetKey || !resolveSceneBundle) {
      return { hasValue: false, value: null as string | null, promise: null as Promise<string | null> | null }
    }
    const raw = resolveSceneBundle(activeAssetKey)
    if (raw !== null && typeof raw === "object" && "then" in raw) {
      const safePromise = Promise.resolve(raw).then((value) => {
        if (typeof value !== "string") return null
        const checked = validateSpotlightSceneBundle(value)
        return checked.ok ? checked.html : null
      }).catch(() => null)
      return { hasValue: false, value: null, promise: safePromise }
    }
    if (typeof raw !== "string") return { hasValue: true, value: null, promise: null }
    const checked = validateSpotlightSceneBundle(raw)
    return { hasValue: true, value: checked.ok ? checked.html : null, promise: null }
  }, [activeAssetKey, open, resolveSceneBundle])

  const activeCacheKey = activeAssetKey ? `${resolveAssetUrl(activeAssetKey)}::${activeAssetKey}` : null
  const [asyncResult, setAsyncResult] = useState<{ readonly key: string; readonly html: string | null } | null>(null)
  const failedKeysRef = useRef<Set<string>>(new Set())
  const openSessionRef = useRef(0)

  useEffect(() => {
    if (!open) {
      failedKeysRef.current.clear()
      openSessionRef.current += 1
      return
    }
    if (!activeAssetKey || syncOverride.hasValue) return
    let cancelled = false
    const session = openSessionRef.current

    const resolveKey = (assetKey: string): Promise<string | null> => {
      if (resolveSceneBundle) {
        return Promise.resolve(resolveSceneBundle(assetKey)).then((value) => {
          if (typeof value !== "string") return null
          const checked = validateSpotlightSceneBundle(value)
          return checked.ok ? checked.html : null
        }).catch(() => null)
      }
      const url = resolveAssetUrl(assetKey)
      const cacheKey = `${url}::${assetKey}`
      if (failedKeysRef.current.has(cacheKey)) return Promise.resolve(null)
      return loadCachedSceneBundle(cacheKey, url).then((html) => {
        if (html === null && openSessionRef.current === session) {
          failedKeysRef.current.add(cacheKey)
        }
        return html
      })
    }

    const activePromise = syncOverride.promise ?? resolveKey(activeAssetKey)
    void activePromise.then((html) => {
      if (!cancelled) setAsyncResult({ key: activeAssetKey, html })
    })
    for (const slide of slides) {
      if (slide.visual.kind === "scene_bundle" && slide.visual.assetKey !== activeAssetKey) {
        void resolveKey(slide.visual.assetKey)
      }
    }
    return () => {
      cancelled = true
    }
  }, [activeAssetKey, open, resolveAssetUrl, resolveSceneBundle, slides, syncOverride.hasValue, syncOverride.promise])

  if (!open || !activeAssetKey) return null
  if (syncOverride.hasValue) return syncOverride.value
  if (!resolveSceneBundle && activeCacheKey && sceneBundleCache.has(activeCacheKey)) {
    return sceneBundleCache.get(activeCacheKey) ?? null
  }
  return asyncResult?.key === activeAssetKey ? asyncResult.html : null
}
