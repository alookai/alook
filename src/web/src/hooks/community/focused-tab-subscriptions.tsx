"use client"

import { useCallback, useContext, useEffect, useRef } from "react"
import { QueryClientContext, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { useCommunityApplicationLocation } from "@/hooks/community/use-community-application-location"
import { useDms } from "@/hooks/community/use-dms"
import { useFriendsPresence } from "@/hooks/community/use-friends"
import { usePresence } from "@/hooks/community/use-server-panels"
import { useServer, useServers } from "@/hooks/community/use-servers"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  consumeVoluntaryLeave,
  isOwnerServerDeleteRouteProtected,
  runAuthoritativeServerEject,
} from "@/lib/community/channels/eject-server"
import { communityServerId } from "@/lib/community/navigation/community-route"
import { clearLastChannel } from "@/lib/community/navigation/last-channel"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { useCommunityWsStore } from "@/stores/community/ws"

function FocusedServerSubscriptions({
  serverId,
  routeCommitted,
  accountId,
}: {
  serverId: string
  routeCommitted: boolean
  accountId: string
}) {
  const queryClient = useQueryClient()
  const router = useRouter()
  const routeFrame = useContext(CommunityRouteContext)
  const { pathname } = useCommunityApplicationLocation()
  const serverAccessRevoked = useCommunityWsStore((state) => state.revokedServerIds.has(serverId))
  const ownerDeleteRouteProtected = isOwnerServerDeleteRouteProtected(queryClient, serverId)
  const { server: currentServer } = useServer(ownerDeleteRouteProtected || serverAccessRevoked ? null : serverId)
  const serversList = useServers()

  usePresence(routeCommitted && currentServer ? serverId : null)

  const cancelPendingNavigation = useCallback(() => {
    getCommunityRuntime(queryClient).ui.get().uiHandlers.cancelPendingNavigation?.()
  }, [queryClient])

  const ejectedServerIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (ejectedServerIdRef.current !== null && ejectedServerIdRef.current !== serverId) {
      ejectedServerIdRef.current = null
    }
    if (!routeCommitted || ejectedServerIdRef.current === serverId) return
    const navigation = routeFrame?.navigation
    if (navigation?.navigationPending && communityServerId(navigation.pendingHref ?? "") !== serverId) return
    if (typeof window !== "undefined" && communityServerId(window.location.pathname) !== serverId) return
    if (runAuthoritativeServerEject({
      serverId,
      servers: serversList.servers,
      isSuccess: serverAccessRevoked || (serversList.isSuccess && serversList.isLiveAuthoritative),
      isFetching: serverAccessRevoked ? false : serversList.isFetching,
      ownerDeleteRouteProtected: isOwnerServerDeleteRouteProtected(queryClient, serverId),
      consumeVoluntaryLeave: (id) => consumeVoluntaryLeave(queryClient, id),
      clearLastChannel,
      toast,
      accountId,
      routeHref: pathname,
      replace: (destination) => {
        cancelPendingNavigation()
        router.replace(destination)
      },
    })) {
      ejectedServerIdRef.current = serverId
    }
  }, [
    accountId,
    cancelPendingNavigation,
    pathname,
    queryClient,
    routeCommitted,
    routeFrame?.navigation,
    router,
    serverAccessRevoked,
    serverId,
    serversList.isFetching,
    serversList.isLiveAuthoritative,
    serversList.isSuccess,
    serversList.servers,
  ])

  return null
}

function FocusedMeSubscriptions({ routeCommitted }: { routeCommitted: boolean }) {
  useDms()
  useFriendsPresence(routeCommitted)
  return null
}

export function FocusedTabSubscriptions({
  serverId,
  isThreadsRoute,
  routeCommitted,
  accountId,
}: {
  serverId: string | null
  isThreadsRoute: boolean
  routeCommitted: boolean
  accountId: string
}) {
  const queryClient = useContext(QueryClientContext)
  const communityDb = useOptionalCommunityDbRegistry()
  if (!queryClient || !communityDb) return null
  if (serverId) {
    return <FocusedServerSubscriptions serverId={serverId} routeCommitted={routeCommitted} accountId={accountId} />
  }
  if (!isThreadsRoute) {
    return <FocusedMeSubscriptions routeCommitted={routeCommitted} />
  }
  return null
}
