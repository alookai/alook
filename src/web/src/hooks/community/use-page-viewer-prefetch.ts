"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { preconnect } from "react-dom"
import {
  applicationKey,
  assertApplicationOwner,
  captureApplicationOwner,
  useApplicationOwner,
} from "@/lib/application-owner"
import {
  fetchPageViewerToken,
  PAGE_VIEWER_PREFETCH_TTL_MS,
  type PageViewerTokenResponse,
} from "@/lib/community/media/open-artifact"
import { normalizeAllowedOrigin } from "@/lib/community/media/open-artifact-policy"

const PREFETCH_INTENT_DELAY_MS = 50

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
) {
  const owner = useApplicationOwner()
  const trimmedSourceMessageId = sourceMessageId?.trim() || undefined

  return useCallback(() => {
    const queryKey = applicationKey(
      owner,
      "open-artifact-viewer-token-prefetch",
      pageId,
      trimmedSourceMessageId ?? null,
    )
    const token = captureApplicationOwner(owner)
    void owner.queryClient.query({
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
    }).catch(() => {})
  }, [owner, pageId, trimmedSourceMessageId])
}

export function useConsumePrefetchedPageViewer(
  pageId: string | null,
  sourceMessageId: string | undefined,
  open: boolean,
) {
  const owner = useApplicationOwner()
  const prefetchKey = useMemo(() => applicationKey(
    owner,
    "open-artifact-viewer-token-prefetch",
    pageId,
    sourceMessageId ?? null,
  ), [owner, pageId, sourceMessageId])

  const [initialData] = useState<PageViewerTokenResponse | undefined>(() => {
    if (!open || !pageId) return undefined
    const state = owner.queryClient.getQueryState<PageViewerTokenResponse>(prefetchKey)
    const data = state?.data
    if (!data?.directUrl || !state?.dataUpdatedAt) return undefined
    const now = Date.now()
    if (now - state.dataUpdatedAt >= PAGE_VIEWER_PREFETCH_TTL_MS) return undefined
    const expiresMs = Date.parse(data.expiresAt)
    if (!Number.isFinite(expiresMs) || expiresMs <= now + 5_000) return undefined
    return data
  })

  useEffect(() => {
    if (initialData) {
      owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
    }
  }, [initialData, owner.queryClient, prefetchKey])

  const clearPrefetch = useCallback(() => {
    owner.queryClient.removeQueries({ queryKey: prefetchKey, exact: true })
  }, [owner.queryClient, prefetchKey])

  return { initialData, clearPrefetch }
}
