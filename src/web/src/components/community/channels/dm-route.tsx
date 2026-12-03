"use client"

import { useEffect, useRef } from "react"
import { toast } from "sonner"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation"
import { DmView } from "./dm-view"
import { DmRouteErrorFrame } from "./dm-route-error-frame"
import { DmLoadingFrame } from "./dm-loading-frame"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { consumeVoluntaryGroupDmExit } from "@/hooks/community/use-group-dm-mutations"
import { useDmProjection, useRouteChannelProjection } from "@/lib/community-db/projections"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useCommunityRuntime } from "@/stores/community/runtime"


import { clearLastMeLocation, getLastMeLeaf, ME_ROOT } from "@/lib/community/last-me-location"
import {
  COMMUNITY_COLD_ENTRY_FALLBACK,
  consumeCommunityColdEntryFailure,
} from "@/lib/community/last-community-route"

export function DmRoute({ dmId, routeCommitted = true }: { dmId: string; routeCommitted?: boolean }) {
  const runtime = useCommunityRuntime()
  const router = useRouter()
  const currentUser = useCurrentUser()
  const verification = useChannelMetadata(null, dmId)
  const routeChannel = useRouteChannelProjection(dmId)
  const knownDmRow = useDmProjection()?.find(dm => dm.id === dmId)
  const knownDm = Boolean(knownDmRow)
  const isGroupDm = routeChannel?.type === "group_dm"
    || verification.data?.type === "group_dm"
    || knownDmRow?.kind === "group_dm"
  const wasGroupDmIdRef = useRef<string | null>(null)
  const blocked = verification.denialCode === "blocked"
  const exitedTarget = useRef<string | null>(null)
  useEffect(() => {
    if (isGroupDm) wasGroupDmIdRef.current = dmId
    if (!routeCommitted || blocked || verification.status !== "denied" || verification.identityKnown || knownDm) return
    const target = JSON.stringify([currentUser.id, dmId])
    if (exitedTarget.current === target) return
    exitedTarget.current = target
    if (wasGroupDmIdRef.current === dmId && !consumeVoluntaryGroupDmExit(dmId)) {
      toast("You no longer have access to this group chat.")
    }
    const href = `/c/me/${encodeURIComponent(dmId)}`
    const destination = consumeCommunityColdEntryFailure(currentUser.id, href)
      ? COMMUNITY_COLD_ENTRY_FALLBACK
      : ME_ROOT
    if (getLastMeLeaf() === dmId) clearLastMeLocation()
    runtime.ui.get().uiHandlers.cancelPendingNavigation?.()
    router.replace(destination)
  }, [currentUser.id, dmId, isGroupDm, routeCommitted, router, runtime, verification.status, verification.identityKnown, knownDm, blocked])

  if (!blocked && verification.status === "retryable-error" && !verification.identityKnown && !knownDm) {
    return <DmRouteErrorFrame onRetry={verification.retry} retrying={verification.retrying}
      reserveBackSlot />
  }
  if (!blocked && !verification.identityKnown && !knownDm && verification.status !== "readable") {
    return <DmLoadingFrame reserveBackSlot />
  }
  return <DmView dmId={dmId} routeCommitted={routeCommitted} onExitGroupDm={() => router.replace(ME_ROOT)} />
}
