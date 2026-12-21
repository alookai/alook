"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { preconnect } from "react-dom"
import { useQuery, type QueryClient } from "@tanstack/react-query"
import { cancelAnalyticsTimer, startAnalyticsTimer, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import {
  applicationKey,
  assertApplicationOwner,
  captureApplicationOwner,
  useApplicationOwner,
} from "@/lib/application-owner"
import {
  fetchDocContent,
  fetchPageViewerToken,
  PAGE_VIEWER_PREFETCH_TTL_MS,
  type AlookDocPayload,
  type PageViewerTokenResponse,
} from "@/lib/community/media/open-artifact"
import { normalizeAllowedOrigin } from "@/lib/community/media/open-artifact-policy"

const PREFETCH_INTENT_DELAY_MS = 50
const inFlightByClient = new WeakMap<QueryClient, Map<string, Promise<PageViewerTokenResponse>>>()
const docInFlightByClient = new WeakMap<QueryClient, Map<string, Promise<AlookDocPayload>>>()

function getInFlightMap(client: QueryClient): Map<string, Promise<PageViewerTokenResponse>> {
  let map = inFlightByClient.get(client)
  if (!map) {
    map = new Map()
    inFlightByClient.set(client, map)
  }
  return map
}

function getDocInFlightMap(client: QueryClient): Map<string, Promise<AlookDocPayload>> {
  let map = docInFlightByClient.get(client)
  if (!map) {
    map = new Map()
    docInFlightByClient.set(client, map)
  }
  return map
}

function extractFreshDoc(
  data: AlookDocPayload | undefined,
  updatedAt: number | undefined,
): AlookDocPayload | undefined {
  if (!data || !updatedAt) return undefined
  if (Date.now() - updatedAt >= PAGE_VIEWER_PREFETCH_TTL_MS) return undefined
  return data
}

function prefetchInFlightKey(userId: string, pageId: string, sourceMessageId: string | undefined): string {
  return `${userId}\0${pageId}\0${sourceMessageId ?? ""}`
}

function extractFreshDirectViewer(
  data: PageViewerTokenResponse | undefined,
  updatedAt: number | undefined,
): PageViewerTokenResponse | undefined {
  if (!data?.directUrl || !updatedAt) return undefined
  const now = Date.now()
  if (now - updatedAt >= PAGE_VIEWER_PREFETCH_TTL_MS) return undefined
  const expiresMs = Date.parse(data.expiresAt)
  if (!Number.isFinite(expiresMs) || expiresMs <= now + 5_000) return undefined
  return data
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(null)
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => resolve(null)
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

export function useDebouncedIntentCallback(
  callback: (() => void) | undefined,
  disabled: boolean,
) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const schedule = useCallback(() => {
    if (disabled || !callback) return
    cancel()
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      callback()
    }, PREFETCH_INTENT_DELAY_MS)
  }, [callback, cancel, disabled])

  useEffect(() => cancel, [cancel])

  return { schedule, cancel }
}

export function usePageViewerPrefetchAction(
  pageId: string,
  sourceMessageId?: string,
  pageType?: string,
) {
  const owner = useApplicationOwner()
  const trimmedSourceMessageId = sourceMessageId?.trim() || undefined

  return useCallback(() => {
    if (pageType === "docs" || pageType === "slides") {
      const queryKey = applicationKey(
        owner,
        "alook-doc-content-prefetch",
        pageId,
        trimmedSourceMessageId ?? null,
      )
      const inFlightMap = getDocInFlightMap(owner.queryClient)
      const flightKey = prefetchInFlightKey(owner.userId, pageId, trimmedSourceMessageId)
      if (inFlightMap.has(flightKey)) return
      const existing = owner.queryClient.getQueryState<AlookDocPayload>(queryKey)
      if (extractFreshDoc(existing?.data, existing?.dataUpdatedAt)) return

      const token = captureApplicationOwner(owner)
      const task = owner.queryClient.query({
        queryKey,
        staleTime: PAGE_VIEWER_PREFETCH_TTL_MS,
        gcTime: PAGE_VIEWER_PREFETCH_TTL_MS,
        queryFn: async ({ signal }) => {
          assertApplicationOwner(token, signal)
          const result = await fetchDocContent(pageId, { signal, sourceMessageId: trimmedSourceMessageId })
          assertApplicationOwner(token, signal)
          return result
        },
      })
      inFlightMap.set(flightKey, task)
      void task.catch(() => {}).finally(() => {
        if (inFlightMap.get(flightKey) === task) inFlightMap.delete(flightKey)
      })
      return
    }

    const queryKey = applicationKey(
      owner,
      "open-artifact-viewer-token-prefetch",
      pageId,
      trimmedSourceMessageId ?? null,
    )
    const inFlightMap = getInFlightMap(owner.queryClient)
    const flightKey = prefetchInFlightKey(owner.userId, pageId, trimmedSourceMessageId)
    if (inFlightMap.has(flightKey)) return
    const existing = owner.queryClient.getQueryState<PageViewerTokenResponse>(queryKey)
    if (extractFreshDirectViewer(existing?.data, existing?.dataUpdatedAt)) return

    const token = captureApplicationOwner(owner)
    const task = owner.queryClient.query({
      queryKey,
      staleTime: PAGE_VIEWER_PREFETCH_TTL_MS,
      gcTime: PAGE_VIEWER_PREFETCH_TTL_MS,
      queryFn: async ({ signal }) => {
        assertApplicationOwner(token, signal)
        const result = await fetchPageViewerToken(pageId, { signal, sourceMessageId: trimmedSourceMessageId })
        assertApplicationOwner(token, signal)
        const contentOrigin = result.contentOrigin ? normalizeAllowedOrigin(result.contentOrigin) : null
        if (contentOrigin) preconnect(contentOrigin)
        return result
      },
    })
    inFlightMap.set(flightKey, task)
    void task.catch(() => {}).finally(() => {
      if (inFlightMap.get(flightKey) === task) inFlightMap.delete(flightKey)
    })
  }, [owner, pageId, pageType, trimmedSourceMessageId])
}

function useConsumePrefetchedDoc(
  pageId: string | null,
  sourceMessageId: string | undefined,
  open: boolean,
) {
  const owner = useApplicationOwner()
  const trimmedSourceMessageId = sourceMessageId?.trim() || undefined
  const prefetchKey = useMemo(() => applicationKey(
    owner,
    "alook-doc-content-prefetch",
    pageId,
    trimmedSourceMessageId ?? null,
  ), [owner, pageId, trimmedSourceMessageId])

  const [initialData] = useState<AlookDocPayload | undefined>(() => {
    if (!open || !pageId) return undefined
    const state = owner.queryClient.getQueryState<AlookDocPayload>(prefetchKey)
    return extractFreshDoc(state?.data, state?.dataUpdatedAt)
  })

  useEffect(() => {
    if (initialData) {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
    }
  }, [initialData, owner.queryClient, prefetchKey])

  const consumeInFlightPrefetch = useCallback(async (signal?: AbortSignal): Promise<AlookDocPayload | null> => {
    if (!pageId) return null
    const state = owner.queryClient.getQueryState<AlookDocPayload>(prefetchKey)
    const ready = extractFreshDoc(state?.data, state?.dataUpdatedAt)
    if (ready) {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
      return ready
    }
    const inFlightMap = getDocInFlightMap(owner.queryClient)
    const flightKey = prefetchInFlightKey(owner.userId, pageId, trimmedSourceMessageId)
    const pending = inFlightMap.get(flightKey)
    if (!pending) return null
    inFlightMap.delete(flightKey)
    try {
      const result = await awaitWithAbort(pending, signal)
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
      if (!result || signal?.aborted) return null
      return result
    } catch {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
      return null
    }
  }, [owner.queryClient, owner.userId, pageId, prefetchKey, trimmedSourceMessageId])

  return { initialData, consumeInFlightPrefetch }
}

const DOC_CONTENT_GC_TIME_MS = 5 * 60_000

export function alookDocContentQueryKey(
  owner: ReturnType<typeof useApplicationOwner>,
  pageId: string | null,
  sourceMessageId?: string,
) {
  return applicationKey(owner, "alook-doc-content", pageId, sourceMessageId?.trim() || null)
}

export function useAlookDocQuery(
  pageId: string | null,
  sourceMessageId: string | undefined,
  open: boolean,
) {
  const owner = useApplicationOwner()
  const { initialData, consumeInFlightPrefetch } = useConsumePrefetchedDoc(pageId, sourceMessageId, open)
  const query = useQuery({
    queryKey: alookDocContentQueryKey(owner, pageId, sourceMessageId),
    enabled: open && pageId !== null,
    initialData,
    staleTime: PAGE_VIEWER_PREFETCH_TTL_MS,
    gcTime: DOC_CONTENT_GC_TIME_MS,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: true,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      assertApplicationOwner(token, signal)
      if (!pageId) throw new Error("No page selected")
      const inFlight = await consumeInFlightPrefetch(signal)
      assertApplicationOwner(token, signal)
      if (inFlight) return inFlight
      const result = await fetchDocContent(pageId, { signal, sourceMessageId })
      assertApplicationOwner(token, signal)
      return result
    },
  }, owner.queryClient)
  useFinishAnalyticsTimerOnPaint("page.open", open && Boolean(query.data), pageId ?? undefined)
  useFinishAnalyticsTimerOnPaint("page.open", open && query.isError && !query.isFetching, pageId ?? undefined, { outcome: "error", errorCode: "doc_load_failed" })
  return query
}

export function useTrackPagePreview(activePageKey: string | null, pageType: string | undefined): void {
  const trackedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!activePageKey || !pageType) return
    if (trackedRef.current !== activePageKey) {
      trackedRef.current = activePageKey
      trackAnalyticsEvent({ kind: "feature", name: "feature.use", surface: pageType, target: "page_preview" })
    }
    startAnalyticsTimer("page.open", "page.open", { surface: pageType })
    return () => cancelAnalyticsTimer("page.open")
  }, [activePageKey, pageType])
}

export function useConsumePrefetchedPageViewer(
  pageId: string | null,
  sourceMessageId: string | undefined,
  open: boolean,
) {
  const owner = useApplicationOwner()
  const trimmedSourceMessageId = sourceMessageId?.trim() || undefined
  const prefetchKey = useMemo(() => applicationKey(
    owner,
    "open-artifact-viewer-token-prefetch",
    pageId,
    trimmedSourceMessageId ?? null,
  ), [owner, pageId, trimmedSourceMessageId])

  const [initialData] = useState<PageViewerTokenResponse | undefined>(() => {
    if (!open || !pageId) return undefined
    const state = owner.queryClient.getQueryState<PageViewerTokenResponse>(prefetchKey)
    return extractFreshDirectViewer(state?.data, state?.dataUpdatedAt)
  })

  useEffect(() => {
    if (initialData) {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
    }
  }, [initialData, owner.queryClient, prefetchKey])

  const clearPrefetch = useCallback(() => {
    if (pageId) {
      getInFlightMap(owner.queryClient).delete(prefetchInFlightKey(owner.userId, pageId, trimmedSourceMessageId))
    }
    owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
  }, [owner.queryClient, owner.userId, pageId, prefetchKey, trimmedSourceMessageId])

  const consumeInFlightPrefetch = useCallback(async (signal?: AbortSignal): Promise<PageViewerTokenResponse | null> => {
    if (!pageId) return null
    const state = owner.queryClient.getQueryState<PageViewerTokenResponse>(prefetchKey)
    const ready = extractFreshDirectViewer(state?.data, state?.dataUpdatedAt)
    if (ready) {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
      return ready
    }
    const inFlightMap = getInFlightMap(owner.queryClient)
    const flightKey = prefetchInFlightKey(owner.userId, pageId, trimmedSourceMessageId)
    const pending = inFlightMap.get(flightKey)
    if (!pending) return null
    inFlightMap.delete(flightKey)
    try {
      const result = await awaitWithAbort(pending, signal)
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
      if (!result || signal?.aborted) return null
      return extractFreshDirectViewer(result, Date.now()) ?? null
    } catch {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
      return null
    }
  }, [owner.queryClient, owner.userId, pageId, prefetchKey, trimmedSourceMessageId])

  return { initialData, clearPrefetch, consumeInFlightPrefetch }
}
