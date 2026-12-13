"use client"

import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { isForum } from "@alook/shared"
import { useChannelMetadata } from "./use-channel-metadata"
import { useCommunityRuntime } from "@/stores/community/runtime"
import {
  communityWsClaimSecondaryChannel,
  communityWsReleaseSecondaryChannel,
} from "./use-community-ws"

export type SplitParentChannelStatus = {
  canRead: boolean
  canSend: boolean | undefined
  identityKnown: boolean
  status: ReturnType<typeof useChannelMetadata>["status"]
  retrying: boolean
  hasCanonical: boolean
  canonicalName: string | null
  channelName: string | null
  isForum: boolean | null
}

export function useSplitParentChannel({
  active,
  serverId,
  channelId,
  onIdentity,
  onStatus,
  retryRef,
}: {
  active: boolean
  serverId: string
  channelId: string
  onIdentity?: (parentId: string, confirmed: boolean) => void
  onStatus?: (status: SplitParentChannelStatus | null) => void
  retryRef?: { current: (() => Promise<void> | void) | null }
}): SplitParentChannelStatus {
  const metadata = useChannelMetadata(serverId, channelId)
  const runtime = useCommunityRuntime()
  const [subscriptionOwner] = useState(() => Symbol("thread-split-secondary"))
  const latestRetryRef = useRef(metadata.retry)

  const canRead = metadata.canRead
  const canSend = metadata.data?.canSend
  const identityKnown = metadata.identityKnown
  const status = metadata.status
  const retrying = metadata.retrying
  const hasCanonical = Boolean(metadata.canonical)
  const canonicalName = metadata.canonical?.name ?? null
  const channelName = metadata.data?.name ?? null
  const dataIsForum = metadata.data ? isForum(metadata.data.type) : null

  const snapshot = useMemo<SplitParentChannelStatus>(() => ({
    canRead,
    canSend,
    identityKnown,
    status,
    retrying,
    hasCanonical,
    canonicalName,
    channelName,
    isForum: dataIsForum,
  }), [canRead, canSend, canonicalName, channelName, dataIsForum, hasCanonical, identityKnown, retrying, status])

  useLayoutEffect(() => {
    latestRetryRef.current = metadata.retry
    if (retryRef) {
      retryRef.current = () => {
        void latestRetryRef.current()
      }
    }
  }, [metadata.retry, retryRef])

  useLayoutEffect(() => {
    onIdentity?.(channelId, identityKnown)
    return () => {
      onIdentity?.(channelId, false)
    }
  }, [channelId, identityKnown, onIdentity])

  useLayoutEffect(() => {
    onStatus?.(snapshot)
  }, [onStatus, snapshot])

  useLayoutEffect(() => () => {
    onStatus?.(null)
    if (retryRef) retryRef.current = null
  }, [onStatus, retryRef])

  useLayoutEffect(() => {
    if (active && canRead) {
      communityWsClaimSecondaryChannel(runtime, subscriptionOwner, channelId)
    } else {
      communityWsReleaseSecondaryChannel(runtime, subscriptionOwner)
    }
    return () => {
      communityWsReleaseSecondaryChannel(runtime, subscriptionOwner)
    }
  }, [active, canRead, channelId, runtime, subscriptionOwner])

  return snapshot
}
