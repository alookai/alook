"use client"

import { useCallback, useEffect, useMemo } from "react"
import { useCommunityApplicationSelector } from "@/hooks/community/use-community-application-location"
import type { CommunityApplicationLocationSnapshot } from "@/lib/community/navigation/application-location"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { dmHref, removeCommunityParam } from "@/lib/community/navigation/community-route"

export function useDmSeqContext({
  dmId,
  historyAllowed,
  navigationAllowed,
  setContextSeq,
  messages,
  messagesReady = true,
  anchorSeq = null,
  resolvedAnchorMessageId = null,
  targetPositionDataState,
  retryingInitialLoad = false,
  isLoading = false,
  isFetching = false,
  isError = false,
  targetLoadError = null,
  onScrollToMessageId,
}: {
  dmId: string
  historyAllowed: boolean
  navigationAllowed: boolean
  setContextSeq: (seq: number | null) => void
  messages?: readonly { id: string; seq?: number | null }[]
  messagesReady?: boolean
  anchorSeq?: number | null
  resolvedAnchorMessageId?: string | null
  targetPositionDataState?: string
  retryingInitialLoad?: boolean
  isLoading?: boolean
  isFetching?: boolean
  isError?: boolean
  targetLoadError?: unknown
  onScrollToMessageId?: (id: string) => void
}) {
  const expectedPath = dmHref(dmId)
  const selectSeqHref = useCallback((snapshot: CommunityApplicationLocationSnapshot) => {
    if (snapshot.pathname !== expectedPath) return ""
    const queryIndex = snapshot.href.indexOf("?")
    if (queryIndex === -1) return ""
    const searchParams = new URLSearchParams(snapshot.href.slice(queryIndex + 1))
    return searchParams.get("seq") ? snapshot.href : ""
  }, [expectedPath])
  const selectFallbackSeqHref = useCallback((pathname: string, searchParams: Pick<URLSearchParams, "get" | "toString"> | null) => {
    if (pathname !== expectedPath || !searchParams?.get("seq")) return ""
    const search = searchParams.toString()
    return search ? `${pathname}?${search}` : ""
  }, [expectedPath])
  const seqRouteHref = useCommunityApplicationSelector(selectSeqHref, selectFallbackSeqHref)
  const router = useRouter()
  const seqParam = useMemo(() => {
    if (!seqRouteHref) return null
    const queryIndex = seqRouteHref.indexOf("?")
    if (queryIndex === -1) return null
    return new URLSearchParams(seqRouteHref.slice(queryIndex + 1)).get("seq")
  }, [seqRouteHref])

  useEffect(() => {
    if (!historyAllowed || !navigationAllowed) {
      setContextSeq(null)
      return
    }
    if (!seqRouteHref || !seqParam) return
    const seq = Number(seqParam)
    if (!Number.isSafeInteger(seq) || seq < 1) return
    const loaded = messages?.find((message) => message.seq === seq)
    if (loaded) {
      onScrollToMessageId?.(loaded.id)
    } else if (
      anchorSeq === seq
      && resolvedAnchorMessageId
      && targetPositionDataState !== "pending"
      && !retryingInitialLoad
      && !isError
      && !targetLoadError
    ) {
      onScrollToMessageId?.(resolvedAnchorMessageId)
    } else if (
      anchorSeq === seq
      && (
        targetPositionDataState === "pending"
        || retryingInitialLoad
        || isLoading
        || isFetching
        || (!messagesReady && !isError && !targetLoadError)
      )
    ) {
      return
    } else if (anchorSeq === seq) {
      return
    } else if (!messagesReady) {
      return
    } else {
      setContextSeq(seq)
    }
    router.replace(removeCommunityParam(seqRouteHref, "seq"), { scroll: false })
  }, [
    anchorSeq,
    historyAllowed,
    isError,
    isFetching,
    isLoading,
    messages,
    messagesReady,
    navigationAllowed,
    onScrollToMessageId,
    resolvedAnchorMessageId,
    retryingInitialLoad,
    router,
    seqParam,
    seqRouteHref,
    setContextSeq,
    targetLoadError,
    targetPositionDataState,
  ])
}
