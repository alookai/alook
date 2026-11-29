"use client"

import { useEffect, useMemo } from "react"
import type { QueryClient } from "@tanstack/react-query"
import {
  materializeMessageStream,
  reduceMessageOverlay,
  type CanonicalMessage,
  type MessageOverlayIds,
  type MessageScope,
} from "@/lib/community/message-stream"
import type { Msg } from "@/lib/community/models/message"
import { getCommunityRuntime } from "@/stores/community/runtime"

type UseConversationTimelineInput = Readonly<{
  client: QueryClient
  channelId: string | null
  scope: MessageScope
  tag: string | null
  canRead: boolean
  revoked: boolean
  denied: boolean
  canonicalBase: CanonicalMessage[]
  presentationResources: ReadonlyMap<string, CanonicalMessage>
  overlay: MessageOverlayIds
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
  } = input

  const reducedOverlay = useMemo(
    () => reduceMessageOverlay(overlay, { type: "baseChanged", messages: canonicalBase }, presentationResources),
    [overlay, canonicalBase, presentationResources],
  )
  const overlayNeedsSync = reducedOverlay.state !== overlay

  useEffect(() => {
    if (!channelId || !overlayNeedsSync) return
    getCommunityRuntime(client).messageStream.actions.dispatch(scope, {
      type: "baseChanged",
      messages: canonicalBase,
    })
  }, [canonicalBase, channelId, client, overlayNeedsSync, scope])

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
