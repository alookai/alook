"use client"

import { useEffect, useMemo } from "react"
import type { QueryClient } from "@tanstack/react-query"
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

  return useMemo<Msg[]>(() => {
    if (!canRead || revoked || denied) return []
    const materialized = materializeMessageStream(
      canonicalBase,
      reducedOverlay.state,
      presentationResources,
    )
    return tag ? materialized.filter((message) => messageMatchesTag(message, tag)) : materialized
  }, [canRead, canonicalBase, denied, presentationResources, reducedOverlay.state, revoked, tag])
}
