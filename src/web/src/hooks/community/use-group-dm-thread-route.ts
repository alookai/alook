"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useSearchParams } from "next/navigation"
import { useConversationActivity } from "@/contexts/view-activity"
import { useCommunityRouteFrame } from "@/contexts/community/route-frame"
import { useCommunityRuntime } from "@/stores/community/runtime"
import {
  communityWsClaimSecondaryChannel,
  communityWsReleaseSecondaryChannel,
  communityWsSubscribe,
  communityWsUnsubscribe,
} from "./use-community-ws"
import { useNativeSystemNotificationConversationDismissal } from "./use-native-system-notifications"
import { dmHref, normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { parsePositiveSeqParam } from "@/lib/community/messages/messages"
import { commitCommunityChannelRoute } from "@/lib/community/navigation/last-community-route"

export function useSecondaryDmChannelClaim(channelId: string | null, enabled: boolean) {
  const active = useConversationActivity()
  const runtime = useCommunityRuntime()
  const [subscriptionOwner] = useState(() => Symbol("group-dm-split-secondary"))
  const claimedRef = useRef(false)
  useLayoutEffect(() => {
    if (active && enabled && channelId) {
      claimedRef.current = true
      communityWsClaimSecondaryChannel(runtime, subscriptionOwner, channelId)
    } else if (claimedRef.current) {
      claimedRef.current = false
      communityWsReleaseSecondaryChannel(runtime, subscriptionOwner)
    }
    return () => {
      if (claimedRef.current) {
        claimedRef.current = false
        communityWsReleaseSecondaryChannel(runtime, subscriptionOwner)
      }
    }
  }, [active, channelId, enabled, runtime, subscriptionOwner])
}

export function useGroupDmThreadRouteLifecycle({
  threadId,
  viewerId,
  targetHref,
  routeCommitted,
  routeReady,
}: {
  threadId: string
  viewerId: string
  targetHref?: string
  routeCommitted: boolean
  routeReady: boolean
}) {
  const active = useConversationActivity()
  const runtime = useCommunityRuntime()
  const { navigation } = useCommunityRouteFrame()
  const committedSearch = useSearchParams()
  const search = targetHref === undefined
    ? committedSearch.toString()
    : normalizeCommunityHref(targetHref).search
  const searchParams = useMemo(() => new URLSearchParams(search), [search])
  const matchingIntent = navigation.entryIntent
    && normalizeCommunityHref(navigation.entryIntent.href).pathname === dmHref(threadId)
    ? navigation.entryIntent
    : null
  const resume = matchingIntent?.resume === true
  const entryIntent = resume ? null : matchingIntent
  const routeAnchorSeq = parsePositiveSeqParam(searchParams.get("seq")) ?? null
  const intentAnchorSeq = entryIntent
    ? (parsePositiveSeqParam(new URLSearchParams(normalizeCommunityHref(entryIntent.href).search).get("seq")) ?? null)
    : undefined
  const scope = JSON.stringify([viewerId, null, threadId])
  const [captured, setCaptured] = useAtom(useCreateAtom({ scope, anchorSeq: routeAnchorSeq }))
  const anchorSeq = intentAnchorSeq !== undefined
    ? intentAnchorSeq
    : routeAnchorSeq ?? (captured.scope === scope ? captured.anchorSeq : null)

  useLayoutEffect(() => {
    if (resume && captured.scope === scope) return
    if (!entryIntent && routeAnchorSeq === null && routeCommitted && captured.scope === scope) return
    const next = intentAnchorSeq !== undefined ? intentAnchorSeq : routeAnchorSeq
    setCaptured((current) => (
      (current.scope === scope && current.anchorSeq === next)
      || (current.anchorSeq === null && next === null)
        ? current
        : { scope, anchorSeq: next }
    ))
  }, [resume, scope, captured.scope, entryIntent, intentAnchorSeq, routeAnchorSeq, routeCommitted, setCaptured])

  useEffect(() => {
    if (!active) return
    runtime.ui.actions.setCurrentChannelId(threadId)
    communityWsSubscribe(runtime, { channelId: threadId })
    return () => {
      runtime.ui.actions.setCurrentChannelId(null)
      communityWsUnsubscribe(runtime)
    }
  }, [active, runtime, threadId])

  useEffect(() => {
    if (!active || !routeCommitted || !routeReady) return
    commitCommunityChannelRoute(viewerId, null, threadId)
  }, [active, routeCommitted, routeReady, threadId, viewerId])

  useNativeSystemNotificationConversationDismissal(
    viewerId,
    { kind: "dm", channelId: threadId },
    active && routeCommitted && routeReady,
  )

  return { searchParams, anchorSeq }
}
