"use client"

import { useCallback, useLayoutEffect, useRef } from "react"
import { useCommunityApplicationSelector } from "./use-community-application-location"
import type { CommunityApplicationLocationSnapshot } from "@/lib/community/navigation/application-location"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { useQueryClient } from "@tanstack/react-query"
import { useConversationActivity } from "@/contexts/view-activity"
import { useCurrentUser } from "@/contexts/community/current-user"
import { channelHref, removeCommunityParam } from "@/lib/community/navigation/community-route"
import {
  registerReadSurface,
  releaseReadSurface,
  submitReadIntentGeneration,
} from "./read-coordinator"
import {
  armThreadOpenerReservationHandoff,
  clearThreadOpenerReservationHandoff,
  completeThreadOpenerReservationHandoff,
  getThreadOpenerReservationHandoff,
  registerThreadOpenerRouteLease,
  releaseThreadOpenerRouteLease,
  terminateThreadOpenerReservationHandoff,
  type ThreadOpenerHandoffTarget,
} from "./inbox-read-reservation"

export const THREAD_OPENER_HANDOFF_PARAM = "inboxThreadOpener"

let fallbackNonce = 0

function createNonce() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  fallbackNonce += 1
  return `opener-${fallbackNonce}`
}

export function armThreadOpenerReadHandoff(
  queryClient: ReturnType<typeof useQueryClient>,
  target: Omit<ThreadOpenerHandoffTarget, "nonce">,
) {
  const nonce = createNonce()
  armThreadOpenerReservationHandoff(queryClient, { ...target, nonce })
  const href = channelHref(target.serverId, target.childChannelId)
  return `${href}?${THREAD_OPENER_HANDOFF_PARAM}=${encodeURIComponent(nonce)}`
}

export function clearThreadOpenerReadHandoff(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  clearThreadOpenerReservationHandoff(queryClient)
}

type RouteLifecycle = "pending" | "ready" | "terminal-error"

export type ThreadOpenerReadHandoff = NonNullable<
  ReturnType<typeof getThreadOpenerReservationHandoff>
>

export function useThreadOpenerRouteGate({
  serverId,
  childChannelId,
  parentChannelId,
  openerMessageId,
  lifecycle,
}: {
  serverId: string
  childChannelId: string
  parentChannelId: string | null
  openerMessageId: string | null
  lifecycle: RouteLifecycle
}) {
  const active = useConversationActivity()
  const queryClient = useQueryClient()
  const router = useRouter()
  const expectedPath = channelHref(serverId, childChannelId)
  const selectHandoffHref = useCallback((snapshot: CommunityApplicationLocationSnapshot) => {
    if (snapshot.pathname !== expectedPath) return ""
    const queryIndex = snapshot.href.indexOf("?")
    if (queryIndex === -1) return ""
    const searchParams = new URLSearchParams(snapshot.href.slice(queryIndex + 1))
    return searchParams.get(THREAD_OPENER_HANDOFF_PARAM) ? snapshot.href : ""
  }, [expectedPath])
  const selectFallbackHandoffHref = useCallback((pathname: string, searchParams: Pick<URLSearchParams, "get" | "toString"> | null) => {
    if (pathname !== expectedPath || !searchParams?.get(THREAD_OPENER_HANDOFF_PARAM)) return ""
    const search = searchParams.toString()
    return search ? `${pathname}?${search}` : ""
  }, [expectedPath])
  const handoffRouteHref = useCommunityApplicationSelector(selectHandoffHref, selectFallbackHandoffHref)
  const nonce = (() => {
    if (!handoffRouteHref) return null
    const queryIndex = handoffRouteHref.indexOf("?")
    return queryIndex === -1
      ? null
      : new URLSearchParams(handoffRouteHref.slice(queryIndex + 1)).get(THREAD_OPENER_HANDOFF_PARAM)
  })()
  const handoff = nonce
    ? getThreadOpenerReservationHandoff(queryClient, nonce)
    : null
  const cleanUrl = useCallback(() => {
    if (!nonce || !handoffRouteHref) return
    router.replace(
      removeCommunityParam(handoffRouteHref, THREAD_OPENER_HANDOFF_PARAM),
      { scroll: false },
    )
  }, [handoffRouteHref, nonce, router])
  const routeMatches = !!handoff
    && handoff.serverId === serverId
    && handoff.childChannelId === childChannelId
  const routeAligned = handoffRouteHref !== ""
  const canonicalMatches = routeMatches
    && lifecycle === "ready"
    && handoff.parentChannelId === parentChannelId
    && handoff.openerMessageId === openerMessageId

  useLayoutEffect(() => {
    if (!active || !nonce || !routeAligned) return
    const lease = registerThreadOpenerRouteLease(
      queryClient,
      nonce,
      serverId,
      childChannelId,
    )
    return () => releaseThreadOpenerRouteLease(lease)
  }, [active, childChannelId, nonce, queryClient, routeAligned, serverId])

  useLayoutEffect(() => {
    if (!active || !nonce || !routeAligned) return
    if (!routeMatches || lifecycle === "terminal-error") {
      terminateThreadOpenerReservationHandoff(queryClient, nonce)
      cleanUrl()
      return
    }
    if (lifecycle === "ready" && !canonicalMatches) {
      terminateThreadOpenerReservationHandoff(queryClient, nonce)
      cleanUrl()
      return
    }
  }, [active, canonicalMatches, cleanUrl, lifecycle, nonce, queryClient, routeAligned, routeMatches])

  return active && routeAligned && canonicalMatches && handoff ? handoff : null
}

export function useClaimThreadOpenerReadHandoff(
  target: ReturnType<typeof getThreadOpenerReservationHandoff> | undefined,
) {
  const queryClient = useQueryClient()
  const currentUser = useCurrentUser()
  const router = useRouter()
  const hasTarget = target != null
  const selectHandoffSearch = useCallback((snapshot: CommunityApplicationLocationSnapshot) => {
    if (!hasTarget) return ""
    const queryIndex = snapshot.href.indexOf("?")
    if (queryIndex === -1) return ""
    const search = snapshot.href.slice(queryIndex + 1)
    return new URLSearchParams(search).get(THREAD_OPENER_HANDOFF_PARAM) ? search : ""
  }, [hasTarget])
  const selectFallbackHandoffSearch = useCallback((_pathname: string, searchParams: Pick<URLSearchParams, "get" | "toString"> | null) => {
    if (!hasTarget || !searchParams?.get(THREAD_OPENER_HANDOFF_PARAM)) return ""
    return searchParams.toString()
  }, [hasTarget])
  const handoffSearch = useCommunityApplicationSelector(selectHandoffSearch, selectFallbackHandoffSearch)
  const leaseRef = useRef<ReturnType<typeof registerReadSurface> | null>(null)
  const claimedNonceRef = useRef<string | null>(null)
  const lifetimeEpochRef = useRef(0)

  useLayoutEffect(() => {
    if (!target || claimedNonceRef.current === target.nonce) return
    if (leaseRef.current) {
      releaseReadSurface(leaseRef.current)
      leaseRef.current = null
      claimedNonceRef.current = null
    }
    const current = getThreadOpenerReservationHandoff(queryClient, target.nonce)
    if (
      !current
      || current.serverId !== target.serverId
      || current.parentChannelId !== target.parentChannelId
      || current.childChannelId !== target.childChannelId
      || current.openerMessageId !== target.openerMessageId
      || current.openerSeq !== target.openerSeq
    ) {
      terminateThreadOpenerReservationHandoff(queryClient, target.nonce)
      return
    }
    const lease = registerReadSurface(
      queryClient,
      currentUser.id,
      { kind: "timeline", channelId: current.parentChannelId },
      0,
      "cancel-uncommitted",
    )
    const generation = submitReadIntentGeneration(lease, {
      kind: "timeline",
      channelId: current.parentChannelId,
      messageId: current.openerMessageId,
      seq: current.openerSeq,
    })
    if (generation === null) {
      releaseReadSurface(lease)
      terminateThreadOpenerReservationHandoff(queryClient, current.nonce)
      return
    }
    leaseRef.current = lease
    claimedNonceRef.current = current.nonce
    completeThreadOpenerReservationHandoff(queryClient, current.nonce, generation)
    const href = `${channelHref(current.serverId, current.childChannelId)}${handoffSearch ? `?${handoffSearch}` : ""}`
    router.replace(
      removeCommunityParam(href, THREAD_OPENER_HANDOFF_PARAM),
      { scroll: false },
    )
  }, [currentUser.id, handoffSearch, queryClient, router, target])

  useLayoutEffect(() => {
    lifetimeEpochRef.current += 1
    return () => {
      const releaseEpoch = ++lifetimeEpochRef.current
      const lease = leaseRef.current
      if (!lease) return
      queueMicrotask(() => {
        if (
          lifetimeEpochRef.current !== releaseEpoch
          || leaseRef.current !== lease
        ) return
        leaseRef.current = null
        claimedNonceRef.current = null
        releaseReadSurface(lease)
      })
    }
  }, [queryClient])
}
