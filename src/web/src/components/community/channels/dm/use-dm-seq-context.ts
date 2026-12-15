"use client"

import { useEffect } from "react"
import { useCommunityApplicationLocation } from "@/hooks/community/use-community-application-location"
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
  const { pathname, searchParams } = useCommunityApplicationLocation()
  const router = useRouter()
  const seqParam = searchParams?.get("seq") ?? null
  const search = searchParams?.toString() ?? ""

  useEffect(() => {
    if (!historyAllowed || !navigationAllowed) {
      setContextSeq(null)
      return
    }
    if (pathname !== dmHref(dmId) || !seqParam) return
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
    const href = `${pathname}${search ? `?${search}` : ""}`
    router.replace(removeCommunityParam(href, "seq"), { scroll: false })
  }, [
    anchorSeq,
    dmId,
    historyAllowed,
    isError,
    isFetching,
    isLoading,
    messages,
    messagesReady,
    navigationAllowed,
    onScrollToMessageId,
    pathname,
    resolvedAnchorMessageId,
    retryingInitialLoad,
    router,
    search,
    seqParam,
    setContextSeq,
    targetLoadError,
    targetPositionDataState,
  ])
}
