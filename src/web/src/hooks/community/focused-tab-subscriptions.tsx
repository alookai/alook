"use client"

import { useCallback, useContext, useEffect, useRef } from "react"
import { QueryClientContext, useQueryClient } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { toast } from "sonner"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { useCommunityApplicationLocation } from "@/hooks/community/use-community-application-location"
import { useDms } from "@/hooks/community/use-dms"
import { useFriendsPresence } from "@/hooks/community/use-friends"
import { usePresence } from "@/hooks/community/use-server-panels"
import { useServer, useServers } from "@/hooks/community/use-servers"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { consumeVoluntaryLeave, isOwnerServerDeleteRouteProtected, runAuthoritativeServerEject, type createOwnerServerDeleteRouteToken } from "@/lib/community/channels/eject-server"
import { communityServerId } from "@/lib/community/navigation/community-route"
import { clearLastChannel } from "@/lib/community/navigation/last-channel"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { useCommunityWsStore } from "@/stores/community/ws"

type ServerRouteSessionOptions = {
  serverId: string
  routeCommitted: boolean
  accountId: string
  pathname: string
  searchParams?: unknown
  navigation?: { navigationPending?: boolean; pendingHref?: string | null } | null
  ownerDeleteRouteScope?: { serverId: string; token: ReturnType<typeof createOwnerServerDeleteRouteToken> } | null
}

export function useServerRoutePresenceAndEject({
  serverId, routeCommitted, accountId, pathname, searchParams, navigation, ownerDeleteRouteScope,
}: ServerRouteSessionOptions) {
  const queryClient = useQueryClient()
  const router = useRouter()
  const ownerDeleteRouteToken = routeCommitted && ownerDeleteRouteScope?.serverId === serverId ? ownerDeleteRouteScope.token : undefined
  const ownerDeleteRouteProtected = useSelector(
    getCommunityRuntime(queryClient).serverEject,
    (state) => state.transactions.has(serverId) || Boolean(ownerDeleteRouteToken && state.tombstones.get(ownerDeleteRouteToken) === serverId),
  )
  const serverAccessRevoked = useCommunityWsStore((state) => state.revokedServerIds.has(serverId))
  const serverQuery = useServer(ownerDeleteRouteProtected || serverAccessRevoked ? null : serverId)
  const serversList = useServers()
  usePresence(routeCommitted && serverQuery.server ? serverId : null)

  const cancelPendingNavigation = useCallback(() => {
    getCommunityRuntime(queryClient).ui.get().uiHandlers.cancelPendingNavigation?.()
  }, [queryClient])

  const ejectedRef = useRef<{ accountId: string; serverId: string } | null>(null)
  useEffect(() => {
    if (ejectedRef.current && (ejectedRef.current.serverId !== serverId || ejectedRef.current.accountId !== accountId)) {
      ejectedRef.current = null
    }
    if (!routeCommitted || (ejectedRef.current?.serverId === serverId && ejectedRef.current.accountId === accountId)) return
    if (navigation?.navigationPending && communityServerId(navigation.pendingHref ?? "") !== serverId) return
    if (typeof window !== "undefined" && communityServerId(window.location.pathname) !== serverId) return
    if (runAuthoritativeServerEject({
      serverId,
      servers: serversList.servers,
      isSuccess: serverAccessRevoked || (serversList.isSuccess && serversList.isLiveAuthoritative),
      isFetching: serverAccessRevoked ? false : serversList.isFetching,
      ownerDeleteRouteProtected: ownerDeleteRouteProtected || isOwnerServerDeleteRouteProtected(queryClient, serverId),
      consumeVoluntaryLeave: (id) => consumeVoluntaryLeave(queryClient, id),
      clearLastChannel,
      toast,
      accountId,
      routeHref: pathname,
      replace: (destination) => { cancelPendingNavigation(); router.replace(destination) },
    })) {
      ejectedRef.current = { accountId, serverId }
    }
  }, [
    accountId, cancelPendingNavigation, navigation?.navigationPending, navigation?.pendingHref,
    ownerDeleteRouteProtected, pathname, queryClient, routeCommitted, router, searchParams,
    serverAccessRevoked, serverId, serversList.isFetching, serversList.isLiveAuthoritative, serversList.isSuccess, serversList.servers,
  ])

  return { serverQuery, serversList, serverAccessRevoked, ownerDeleteRouteProtected, ownerDeleteRouteToken, cancelPendingNavigation }
}

function FocusedServerSubscriptions({ serverId, routeCommitted, accountId }: { serverId: string; routeCommitted: boolean; accountId: string }) {
  const routeFrame = useContext(CommunityRouteContext)
  const { pathname } = useCommunityApplicationLocation()
  useServerRoutePresenceAndEject({ serverId, routeCommitted, accountId, pathname, navigation: routeFrame?.navigation })
  return null
}

function FocusedMeSubscriptions({ routeCommitted }: { routeCommitted: boolean }) {
  useDms()
  useFriendsPresence(routeCommitted)
  return null
}

export function FocusedTabSubscriptions({ serverId, isThreadsRoute, routeCommitted, accountId }: {
  serverId: string | null; isThreadsRoute: boolean; routeCommitted: boolean; accountId: string
}) {
  const queryClient = useContext(QueryClientContext)
  const communityDb = useOptionalCommunityDbRegistry()
  if (!queryClient || !communityDb) return null
  if (serverId) return <FocusedServerSubscriptions serverId={serverId} routeCommitted={routeCommitted} accountId={accountId} />
  return isThreadsRoute ? null : <FocusedMeSubscriptions routeCommitted={routeCommitted} />
}
