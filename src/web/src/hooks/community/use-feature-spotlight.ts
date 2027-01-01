"use client"

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { QueryClient, QueryClientContext, useQuery, useQueryClient } from "@tanstack/react-query"
import { sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import { getClientPlatform, isDesktop, isMobile, isTauri } from "@alook/shared/mode"
import {
  selectEligibleFeatureSpotlight,
  validateSpotlightSceneBundle,
  type FeatureSpotlightCatalogEntry,
  type FeatureSpotlightDismissAction,
  type FeatureSpotlightPlatform,
  type FeatureSpotlightSlide,
} from "@alook/shared/feature-spotlight"
import type { Breakpoint } from "@/hooks/use-mobile"
import { useRegisterFeatureSpotlightOpener } from "@/hooks/community/use-community-dialog-triggers"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useDesktopOnboardingCompleted } from "@/lib/community/desktop-onboarding-bridge"
import {
  FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY,
  featureSpotlightStateQueryKey,
  fetchFeatureSpotlightCatalog,
  fetchFeatureSpotlightUserState,
  fetchSpotlightSceneBundle,
  postFeatureSpotlightDismiss,
  type FeatureSpotlightUserState,
} from "@/lib/community/feature-spotlight-api"
import { ApiError } from "@/lib/errors"

export const FEATURE_SPOTLIGHT_DWELL_MS = 1_500
const SPOTLIGHT_STALE_TIME_MS = 5 * 60_000
const SPOTLIGHT_GC_TIME_MS = 30 * 60_000
const SPOTLIGHT_DIALOG_TESTID = "community-feature-spotlight-dialog"
const EMPTY_SPOTLIGHTS: readonly FeatureSpotlightCatalogEntry[] = []

const sessionDismissedByAccount = new Map<string, Set<string>>()
const inflightDismissKeys = new Set<string>()
const MAX_CACHED_SCENE_BUNDLES = 32
const sceneBundleCache = new Map<string, string>()
const inflightSceneBundles = new Map<string, Promise<string | null>>()

function getSessionDismissedSet(accountId: string): Set<string> {
  let set = sessionDismissedByAccount.get(accountId)
  if (!set) {
    set = new Set<string>()
    sessionDismissedByAccount.set(accountId, set)
  }
  return set
}

export function resetFeatureSpotlightSessionForTests(): void {
  sessionDismissedByAccount.clear()
  inflightDismissKeys.clear()
  sceneBundleCache.clear()
  inflightSceneBundles.clear()
}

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

export function resolveSpotlightPlatform(breakpoint: Breakpoint): FeatureSpotlightPlatform {
  if (isTauri() && isMobile()) {
    const ua = typeof navigator === "undefined" ? "" : navigator.userAgent
    if (/android/i.test(ua)) return "android"
    if (/iphone|ipad|ipod/i.test(ua)) return "ios"
    return "mobile"
  }
  if (isTauri() && isDesktop()) return "desktop"
  if (getClientPlatform() === "mobile" || breakpoint === "mobile") return "mobile"
  return "web"
}

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false
  if (el.isContentEditable) return true
  const tag = el.tagName
  if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return true
  return el.getAttribute("role") === "textbox"
    || Boolean(el.closest('[contenteditable="true"], [data-testid="community-composer-input"]'))
}

function hasOtherVisibleOverlayInDocument(): boolean {
  if (typeof document === "undefined") return false
  const overlays = document.querySelectorAll(
    '[data-slot="dialog-content"], [data-slot="alert-dialog-content"], [data-slot="sheet-content"]',
  )
  for (const overlay of overlays) {
    if (overlay.getAttribute("data-testid") === SPOTLIGHT_DIALOG_TESTID) continue
    if (overlay.hasAttribute("data-closed")) continue
    return true
  }
  return false
}

function hasPendingInviteRoute(): boolean {
  if (typeof window === "undefined") return false
  const path = window.location?.pathname ?? ""
  if (path.startsWith("/c/invite")) return true
  return typeof document !== "undefined"
    && document.querySelector('[data-slot="invite-accept-modal"]') !== null
}

export function useVisibleDwellReached(active: boolean, dwellMs: number): number | null {
  const [reachedAt, setReachedAt] = useState<number | null>(null)
  const elapsedRef = useRef(0)

  useEffect(() => {
    if (!active || reachedAt !== null) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let startedAt: number | null = null

    const pause = () => {
      if (startedAt !== null) {
        elapsedRef.current += Math.max(0, Date.now() - startedAt)
        startedAt = null
      }
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }

    const resume = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      if (startedAt !== null) return
      const remaining = Math.max(0, dwellMs - elapsedRef.current)
      startedAt = Date.now()
      timer = setTimeout(() => {
        startedAt = null
        timer = null
        elapsedRef.current = dwellMs
        setReachedAt(Date.now())
      }, remaining)
    }

    const onVisibility = () => {
      if (document.visibilityState === "hidden") pause()
      else resume()
    }

    resume()
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility)
    }
    return () => {
      pause()
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility)
      }
    }
  }, [active, dwellMs, reachedAt])

  return reachedAt
}

function useSafeMomentSignals(active: boolean) {
  const [isDocumentVisible, setIsDocumentVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden",
  )
  const [isComposerFocused, setIsComposerFocused] = useState(() =>
    typeof document === "undefined" ? false : isEditableElement(document.activeElement),
  )
  const [checkedAt, setCheckedAt] = useState<number | null>(null)

  useEffect(() => {
    if (!active || typeof document === "undefined") return
    const syncVisibility = () => {
      setIsDocumentVisible(document.visibilityState !== "hidden")
      setCheckedAt(Date.now())
    }
    const syncFocus = () => {
      setIsComposerFocused(isEditableElement(document.activeElement))
      setCheckedAt(Date.now())
    }
    syncVisibility()
    syncFocus()
    document.addEventListener("visibilitychange", syncVisibility)
    document.addEventListener("focusin", syncFocus)
    document.addEventListener("focusout", syncFocus)
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility)
      document.removeEventListener("focusin", syncFocus)
      document.removeEventListener("focusout", syncFocus)
    }
  }, [active])

  return { isDocumentVisible, isComposerFocused, checkedAt }
}

function isRetryableDismissError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.kind === "network" || error.kind === "timeout" || error.status >= 500
  }
  return error instanceof TypeError
}

const noopQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

/**
 * Shared read of `latestSpotlight` for manual reopen surfaces (User Settings & Quick Switcher).
 * Safely returns `null` when rendered outside a TanStack QueryClientProvider (e.g. isolated tests/stories).
 */
export function useLatestFeatureSpotlight(enabled = true): FeatureSpotlightCatalogEntry | null {
  const existingQueryClient = useContext(QueryClientContext)
  const catalogQuery = useQuery(
    {
      queryKey: FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY,
      queryFn: ({ signal }) => fetchFeatureSpotlightCatalog(signal),
      enabled: enabled && Boolean(existingQueryClient),
      staleTime: SPOTLIGHT_STALE_TIME_MS,
      gcTime: SPOTLIGHT_GC_TIME_MS,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    existingQueryClient ?? noopQueryClient,
  )
  return catalogQuery.data?.latestSpotlight ?? null
}

export function useFeatureSpotlight({
  accountId,
  breakpoint,
  hasActiveShellOverlay,
}: {
  readonly accountId: string
  readonly breakpoint: Breakpoint
  readonly hasActiveShellOverlay: boolean
}) {
  const queryClient = useQueryClient()
  const desktopCompleted = useDesktopOnboardingCompleted(accountId)
  const isOnboardingOpen = isTauri() && isDesktop() && !desktopCompleted
  const [manualOpen, setManualOpen] = useState(false)
  const [sessionState, setSessionState] = useState<{
    readonly accountId: string
    readonly ids: readonly string[]
  }>(() => ({ accountId, ids: [...getSessionDismissedSet(accountId)] }))

  const dwellReachedAt = useVisibleDwellReached(Boolean(accountId), FEATURE_SPOTLIGHT_DWELL_MS)
  const dwellReached = dwellReachedAt !== null
  const { isDocumentVisible, isComposerFocused, checkedAt } = useSafeMomentSignals(
    dwellReached && !manualOpen,
  )

  const requestManualOpen = useCallback(() => {
    setManualOpen(true)
  }, [])
  useRegisterFeatureSpotlightOpener(requestManualOpen)

  useEffect(() => {
    if (!accountId || typeof window === "undefined") return
    const handlePageHide = () => {
      void queryClient.cancelQueries({ queryKey: FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY })
      void queryClient.cancelQueries({ queryKey: featureSpotlightStateQueryKey(accountId) })
    }
    window.addEventListener("pagehide", handlePageHide)
    return () => {
      window.removeEventListener("pagehide", handlePageHide)
    }
  }, [accountId, queryClient])

  const catalogQuery = useQuery({
    queryKey: FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY,
    queryFn: ({ signal }) => fetchFeatureSpotlightCatalog(signal),
    enabled: Boolean(accountId) && (dwellReached || manualOpen),
    staleTime: SPOTLIGHT_STALE_TIME_MS,
    gcTime: SPOTLIGHT_GC_TIME_MS,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  const activeSpotlights = catalogQuery.data?.activeSpotlights ?? EMPTY_SPOTLIGHTS
  const latestSpotlight = catalogQuery.data?.latestSpotlight ?? null

  const stateQuery = useQuery({
    queryKey: featureSpotlightStateQueryKey(accountId),
    queryFn: ({ signal }) => fetchFeatureSpotlightUserState(signal),
    enabled: Boolean(accountId) && activeSpotlights.length > 0,
    staleTime: SPOTLIGHT_STALE_TIME_MS,
    gcTime: SPOTLIGHT_GC_TIME_MS,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  const dismissedIds = useMemo(() => {
    const merged = new Set<string>(stateQuery.data?.dismissedIds ?? [])
    for (const id of getSessionDismissedSet(accountId)) merged.add(id)
    if (sessionState.accountId === accountId) {
      for (const id of sessionState.ids) merged.add(id)
    }
    return merged
  }, [accountId, sessionState, stateQuery.data?.dismissedIds])

  const autoSpotlight = useMemo(() => {
    if (dwellReachedAt === null || manualOpen || !stateQuery.data || activeSpotlights.length === 0) {
      return null
    }
    const createdMs = stateQuery.data.accountCreatedAt
      ? Date.parse(stateQuery.data.accountCreatedAt)
      : Number.NaN
    const nowMs = checkedAt ?? dwellReachedAt
    const accountAgeMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : null
    return selectEligibleFeatureSpotlight(activeSpotlights, {
      nowMs,
      platform: resolveSpotlightPlatform(breakpoint),
      accountAgeMs,
      hasSentMessage: stateQuery.data.hasSentMessage,
      dismissedIds,
      isOnboardingOpen,
      isComposerFocused,
      hasOpenDialogOrSheet: hasActiveShellOverlay || hasOtherVisibleOverlayInDocument(),
      hasPendingInviteModal: hasPendingInviteRoute(),
      isDocumentVisible,
    })
  }, [
    activeSpotlights,
    breakpoint,
    checkedAt,
    dismissedIds,
    dwellReachedAt,
    hasActiveShellOverlay,
    isComposerFocused,
    isDocumentVisible,
    isOnboardingOpen,
    manualOpen,
    stateQuery.data,
  ])

  const activeSpotlight = manualOpen ? latestSpotlight : autoSpotlight
  const activeSpotlightId = activeSpotlight?.id ?? null
  const open = activeSpotlight !== null
  const lastShownKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (!open || !activeSpotlightId) {
      lastShownKeyRef.current = null
      return
    }
    const showKey = `${manualOpen ? "manual" : "auto"}:${activeSpotlightId}`
    if (lastShownKeyRef.current === showKey) return
    lastShownKeyRef.current = showKey
    trackAnalyticsEvent({
      kind: "feature",
      name: "spotlight.shown",
      surface: manualOpen ? "spotlight_manual" : "spotlight_auto",
      target: sanitizeAnalyticsSlug(activeSpotlightId),
    })
  }, [activeSpotlightId, manualOpen, open])

  const dismissSpotlight = useCallback((
    spotlight: FeatureSpotlightCatalogEntry,
    action: FeatureSpotlightDismissAction,
  ) => {
    const capturedAccountId = accountId
    const spotlightId = spotlight.id
    setManualOpen(false)
    if (!capturedAccountId) return

    const sessionSet = getSessionDismissedSet(capturedAccountId)
    const alreadySessionDismissed = sessionSet.has(spotlightId)
    sessionSet.add(spotlightId)
    setSessionState({ accountId: capturedAccountId, ids: [...sessionSet] })

    queryClient.setQueryData<FeatureSpotlightUserState>(
      featureSpotlightStateQueryKey(capturedAccountId),
      (prev) => {
        if (!prev) return prev
        if (prev.dismissedIds.includes(spotlightId)) return prev
        return { ...prev, dismissedIds: [...prev.dismissedIds, spotlightId] }
      },
    )

    const dedupeKey = `${capturedAccountId}:${spotlightId}`
    if (alreadySessionDismissed || inflightDismissKeys.has(dedupeKey)) return
    inflightDismissKeys.add(dedupeKey)

    void (async () => {
      try {
        await postFeatureSpotlightDismiss(spotlightId, action)
      } catch (err) {
        if (isRetryableDismissError(err)) {
          try {
            await postFeatureSpotlightDismiss(spotlightId, action)
          } catch { /* best-effort; session dismissal still prevents re-open */ }
        }
      } finally {
        inflightDismissKeys.delete(dedupeKey)
      }
    })()
  }, [accountId, queryClient])

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen) setManualOpen(false)
  }, [])

  return {
    open,
    activeSpotlight,
    latestSpotlight,
    dismissSpotlight,
    handleOpenChange,
  }
}
