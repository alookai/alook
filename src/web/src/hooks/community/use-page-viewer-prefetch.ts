"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { preconnect } from "react-dom"
import { useQuery, type Query, type QueryClient } from "@tanstack/react-query"
import {
  cancelAnalyticsTimer,
  markAnalyticsTimerPhase,
  peekAnalyticsTimerToken,
  trackAnalyticsEvent,
} from "@/lib/analytics-foundation"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import {
  applicationKey,
  assertApplicationOwner,
  captureApplicationOwner,
  useApplicationOwner,
} from "@/lib/application-owner"
import { webSdk } from "@/lib/alook-sdk"
import type {
  AlookDocPayload,
  PageViewerTokenResponse,
} from "@/lib/community/media/open-artifact"
import { PAGE_VIEWER_PREFETCH_TTL_MS } from "@/lib/community/media/open-artifact-meta"
import { normalizeAllowedOrigin } from "@/lib/community/media/open-artifact-policy"

const loadOpenArtifactApi = () => import("@/lib/community/media/open-artifact")

const PREFETCH_INTENT_DELAY_MS = 50
const inFlightByClient = new WeakMap<QueryClient, Map<string, Promise<PageViewerTokenResponse>>>()
const docInFlightByClient = new WeakMap<QueryClient, Map<string, Promise<AlookDocPayload>>>()

function getClientInFlightMap<T>(
  store: WeakMap<QueryClient, Map<string, Promise<T>>>,
  client: QueryClient,
): Map<string, Promise<T>> {
  let map = store.get(client)
  if (!map) {
    map = new Map()
    store.set(client, map)
  }
  return map
}

function startOwnedPrefetch<T>({
  owner,
  queryKey,
  inFlightStore,
  flightKey,
  extractFresh,
  fetchFn,
  onFreshResult,
}: {
  owner: ReturnType<typeof useApplicationOwner>
  queryKey: ReturnType<typeof applicationKey>
  inFlightStore: WeakMap<QueryClient, Map<string, Promise<T>>>
  flightKey: string
  extractFresh: (data: T | undefined, updatedAt: number | undefined) => T | undefined
  fetchFn: (signal: AbortSignal | undefined) => Promise<T>
  onFreshResult?: (result: T) => void
}) {
  const inFlightMap = getClientInFlightMap(inFlightStore, owner.queryClient)
  if (inFlightMap.has(flightKey)) return
  const existing = owner.queryClient.getQueryState<T>(queryKey)
  if (extractFresh(existing?.data, existing?.dataUpdatedAt)) return

  const token = captureApplicationOwner(owner)
  const task = owner.queryClient.query({
    queryKey,
    staleTime: PAGE_VIEWER_PREFETCH_TTL_MS,
    gcTime: PAGE_VIEWER_PREFETCH_TTL_MS,
    queryFn: async ({ signal }) => {
      assertApplicationOwner(token, signal)
      const result = await fetchFn(signal)
      assertApplicationOwner(token, signal)
      onFreshResult?.(result)
      return result
    },
  })
  inFlightMap.set(flightKey, task)
  void task.catch(() => {}).finally(() => {
    if (inFlightMap.get(flightKey) === task) inFlightMap.delete(flightKey)
  })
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
    const flightKey = prefetchInFlightKey(owner.userId, pageId, trimmedSourceMessageId)
    if (pageType === "docs" || pageType === "slides" || pageType === "dashboard" || pageType === "skill") {
      const contentState = owner.queryClient.getQueryState<AlookDocPayload>(
        alookDocContentQueryKey(owner, pageId, trimmedSourceMessageId),
      )
      if (extractFreshDoc(contentState?.data, contentState?.dataUpdatedAt)) return
      startOwnedPrefetch({
        owner,
        queryKey: applicationKey(owner, "alook-doc-content-prefetch", pageId, trimmedSourceMessageId ?? null),
        inFlightStore: docInFlightByClient,
        flightKey,
        extractFresh: extractFreshDoc,
        fetchFn: async (signal) => {
          const { fetchDocContent } = await loadOpenArtifactApi()
          return fetchDocContent(pageId, { signal, sourceMessageId: trimmedSourceMessageId })
        },
      })
      return
    }

    startOwnedPrefetch({
      owner,
      queryKey: applicationKey(owner, "open-artifact-viewer-token-prefetch", pageId, trimmedSourceMessageId ?? null),
      inFlightStore: inFlightByClient,
      flightKey,
      extractFresh: extractFreshDirectViewer,
      fetchFn: async (signal) => {
        const dataPromise = webSdk.pages.getViewerToken(pageId, trimmedSourceMessageId, { signal })
        const [{ parsePageViewerTokenResponse }, data] = await Promise.all([
          loadOpenArtifactApi(),
          dataPromise,
        ])
        return parsePageViewerTokenResponse(data)
      },
      onFreshResult: (result) => {
        const contentOrigin = result.contentOrigin ? normalizeAllowedOrigin(result.contentOrigin) : null
        if (contentOrigin) preconnect(contentOrigin)
      },
    })
  }, [owner, pageId, pageType, trimmedSourceMessageId])
}

function useConsumePrefetchedValue<T>({
  pageId,
  sourceMessageId,
  open,
  keyPrefix,
  inFlightStore,
  extractFresh,
  validateSettled,
}: {
  pageId: string | null
  sourceMessageId: string | undefined
  open: boolean
  keyPrefix: string
  inFlightStore: WeakMap<QueryClient, Map<string, Promise<T>>>
  extractFresh: (data: T | undefined, updatedAt: number | undefined) => T | undefined
  validateSettled?: (result: T) => T | null
}) {
  const owner = useApplicationOwner()
  const trimmedSourceMessageId = sourceMessageId?.trim() || undefined
  const prefetchKey = useMemo(
    () => applicationKey(owner, keyPrefix, pageId, trimmedSourceMessageId ?? null),
    [keyPrefix, owner, pageId, trimmedSourceMessageId],
  )

  const [initialData] = useState<T | undefined>(() => {
    if (!open || !pageId) return undefined
    const state = owner.queryClient.getQueryState<T>(prefetchKey)
    return extractFresh(state?.data, state?.dataUpdatedAt)
  })

  useEffect(() => {
    if (initialData) {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
    }
  }, [initialData, owner.queryClient, prefetchKey])

  const clearPrefetch = useCallback(() => {
    if (pageId) {
      getClientInFlightMap(inFlightStore, owner.queryClient).delete(
        prefetchInFlightKey(owner.userId, pageId, trimmedSourceMessageId),
      )
    }
    owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
  }, [inFlightStore, owner.queryClient, owner.userId, pageId, prefetchKey, trimmedSourceMessageId])

  const consumeInFlightPrefetch = useCallback(async (signal?: AbortSignal): Promise<T | null> => {
    if (!pageId) return null
    const state = owner.queryClient.getQueryState<T>(prefetchKey)
    const ready = extractFresh(state?.data, state?.dataUpdatedAt)
    if (ready) {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
      return ready
    }
    const inFlightMap = getClientInFlightMap(inFlightStore, owner.queryClient)
    const flightKey = prefetchInFlightKey(owner.userId, pageId, trimmedSourceMessageId)
    const pending = inFlightMap.get(flightKey)
    if (!pending) return null
    inFlightMap.delete(flightKey)
    try {
      const result = await awaitWithAbort(pending, signal)
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
      if (!result || signal?.aborted) return null
      return validateSettled ? validateSettled(result) : result
    } catch {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
      return null
    }
  }, [extractFresh, inFlightStore, owner.queryClient, owner.userId, pageId, prefetchKey, trimmedSourceMessageId, validateSettled])

  return { initialData, clearPrefetch, consumeInFlightPrefetch }
}

function useConsumePrefetchedDoc(
  pageId: string | null,
  sourceMessageId: string | undefined,
  open: boolean,
) {
  return useConsumePrefetchedValue({
    pageId,
    sourceMessageId,
    open,
    keyPrefix: "alook-doc-content-prefetch",
    inFlightStore: docInFlightByClient,
    extractFresh: extractFreshDoc,
  })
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
  options?: {
    refetchInterval?: number | false | ((query: Query<AlookDocPayload, Error>) => number | false)
    conditionalPoll?: boolean
  },
) {
  const owner = useApplicationOwner()
  const { initialData, consumeInFlightPrefetch } = useConsumePrefetchedDoc(pageId, sourceMessageId, open)
  const queryKey = alookDocContentQueryKey(owner, pageId, sourceMessageId)
  const query = useQuery({
    queryKey,
    enabled: open && pageId !== null,
    initialData,
    staleTime: PAGE_VIEWER_PREFETCH_TTL_MS,
    gcTime: DOC_CONTENT_GC_TIME_MS,
    retry: false,
    refetchInterval: options?.refetchInterval ?? false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: true,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      assertApplicationOwner(token, signal)
      if (!pageId) throw new Error("No page selected")
      const inFlight = await consumeInFlightPrefetch(signal)
      assertApplicationOwner(token, signal)
      if (inFlight) {
        markAnalyticsTimerPhase("page.open", "fetch_ready", pageId)
        return inFlight
      }
      const cached = options?.conditionalPoll ? owner.queryClient.getQueryData<AlookDocPayload>(queryKey) : undefined
      const { fetchDocContent } = await loadOpenArtifactApi()
      const result = await fetchDocContent(pageId, {
        signal,
        sourceMessageId,
        ...(cached?.etag ? { ifNoneMatch: cached.etag, fallback: cached } : {}),
      })
      assertApplicationOwner(token, signal)
      markAnalyticsTimerPhase("page.open", "fetch_ready", pageId)
      return result
    },
  }, owner.queryClient)
  useFinishAnalyticsTimerOnPaint("page.open", open && Boolean(query.data), pageId ?? undefined, {
    matchId: pageId ?? undefined,
    waiting: open && !query.data && !query.isError,
    chunkReady: open,
  })
  useFinishAnalyticsTimerOnPaint("page.open", open && query.isError && !query.isFetching, pageId ?? undefined, {
    matchId: pageId ?? undefined,
    outcome: "error",
    errorCode: "doc_load_failed",
  })
  return query
}

export function useTrackPagePreview(
  activePageKey: string | null,
  pageType: string | undefined,
  pageId?: string | null,
): void {
  const trackedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!activePageKey || !pageType) return
    if (trackedRef.current !== activePageKey) {
      trackedRef.current = activePageKey
      trackAnalyticsEvent({ kind: "feature", name: "feature.use", surface: pageType, target: "page_preview" })
    }
  }, [activePageKey, pageType])
  useLayoutEffect(() => {
    if (!activePageKey) return
    const token = peekAnalyticsTimerToken("page.open", pageId ?? undefined)
    if (!token) return
    return () => cancelAnalyticsTimer("page.open", token)
  }, [activePageKey, pageId])
}

const validateSettledDirectViewer = (result: PageViewerTokenResponse) =>
  extractFreshDirectViewer(result, Date.now()) ?? null

export function useConsumePrefetchedPageViewer(
  pageId: string | null,
  sourceMessageId: string | undefined,
  open: boolean,
) {
  return useConsumePrefetchedValue({
    pageId,
    sourceMessageId,
    open,
    keyPrefix: "open-artifact-viewer-token-prefetch",
    inFlightStore: inFlightByClient,
    extractFresh: extractFreshDirectViewer,
    validateSettled: validateSettledDirectViewer,
  })
}
