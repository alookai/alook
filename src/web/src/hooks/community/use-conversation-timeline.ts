"use client"

import { useEffect, useMemo, useState } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { peekAnalyticsTimerToken } from "@/lib/analytics-foundation"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import {
  materializeMessageStream,
  reduceMessageOverlay,
  type CanonicalMessage,
  type MessageOverlayIds,
  type MessageStreamScope,
} from "@/lib/community/messages/message-stream"
import type { Msg } from "@/lib/community/models/message"
import { getCommunityRuntime } from "@/stores/community/runtime"

type UseConversationTimelineInput = Readonly<{
  client: QueryClient
  channelId: string | null
  scope: MessageStreamScope
  tag: string | null
  canRead: boolean
  revoked: boolean
  denied: boolean
  canonicalBase: CanonicalMessage[]
  presentationResources: ReadonlyMap<string, CanonicalMessage>
  overlay: MessageOverlayIds
  pruneContained?: boolean
}>

function messageMatchesTag(message: Msg, tag: string | null): boolean {
  return !tag || message.thread?.tags?.includes(tag) === true
}

function findLatestOutboxKey(overlay: MessageOverlayIds): string | null {
  let latestOrdinal = -1
  let latestKey: string | null = null
  for (const intent of overlay.outboxByNonce.values()) {
    if (intent.localOrdinal > latestOrdinal) {
      latestOrdinal = intent.localOrdinal
      latestKey = `${intent.localOrdinal}:${intent.nonce}`
    }
  }
  return latestKey
}

export function useConversationTimeline(input: UseConversationTimelineInput): Msg[] {
  const {
    client,
    channelId,
    scope,
    tag,
    canRead,
    revoked,
    denied,
    canonicalBase,
    presentationResources,
    overlay,
    pruneContained = false,
  } = input

  const reducedOverlay = useMemo(
    () => reduceMessageOverlay(overlay, { type: "baseChanged", messages: canonicalBase, pruneContained }, presentationResources),
    [overlay, canonicalBase, presentationResources, pruneContained],
  )
  const overlayNeedsSync = reducedOverlay.state !== overlay

  useEffect(() => {
    if (!channelId || !overlayNeedsSync) return
    getCommunityRuntime(client).messageStream.actions.dispatch(scope, {
      type: "baseChanged",
      messages: canonicalBase,
      pruneContained,
    })
  }, [canonicalBase, channelId, client, overlayNeedsSync, pruneContained, scope])

  const messages = useMemo<Msg[]>(() => {
    if (!canRead || revoked || denied) return []
    const materialized = materializeMessageStream(
      canonicalBase,
      reducedOverlay.state,
      presentationResources,
    )
    return tag ? materialized.filter((message) => messageMatchesTag(message, tag)) : materialized
  }, [canRead, canonicalBase, denied, presentationResources, reducedOverlay.state, revoked, tag])

  const latestOutboxKey = findLatestOutboxKey(reducedOverlay.state)
  const latestTailId = messages.at(-1)?.id ?? null
  const pendingSendToken = peekAnalyticsTimerToken("message.send_optimistic")
  const candidateKey = latestOutboxKey
    ?? (pendingSendToken > 0 && latestTailId ? `msg:${latestTailId}` : null)
  const [optimisticLatch, setOptimisticLatch] = useState<{
    channelId: string | null
    key: string | null
  }>({ channelId, key: null })
  const activeLatch = optimisticLatch.channelId === channelId
    ? (candidateKey && candidateKey !== optimisticLatch.key
      ? { channelId, key: candidateKey }
      : optimisticLatch)
    : { channelId, key: candidateKey }
  if (activeLatch !== optimisticLatch) setOptimisticLatch(activeLatch)

  useFinishAnalyticsTimerOnPaint(
    "message.send_optimistic",
    Boolean(activeLatch.key) && canRead && !revoked && !denied,
    activeLatch.key ? `${channelId ?? ""}:${activeLatch.key}` : undefined,
  )

  return messages
}
