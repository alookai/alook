"use client"

import { useContext, useEffect } from "react"
import { usePathname } from "next/navigation"
import { useQueryClient } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { CommunityApplicationNavigation } from "@/contexts/community/application-navigation"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { useCommunityApplicationPathnameSelector } from "@/hooks/community/use-community-application-location"
import { readCommunityApplicationPathname } from "@/lib/community/navigation/application-location"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { toast } from "sonner"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useServers } from "@/hooks/community/use-servers"
import { communityServerId } from "@/lib/community/navigation/community-route"
import {
  consumeVoluntaryLeave,
  runAuthoritativeServerEject,
} from "@/lib/community/channels/eject-server"
import { clearLastChannel } from "@/lib/community/navigation/last-channel"

export function OwnerServerDeleteRouteGuard() {
  const applicationNavigation = useContext(CommunityApplicationNavigation)
  const serverId = useCommunityApplicationPathnameSelector(communityServerId)
  const nextPathnameRef = useLatestRef(usePathname() ?? "")
  const router = useRouter()
  const currentUser = useCurrentUser()
  const queryClient = useQueryClient()
  const list = useServers()
  const completed = useSelector(getCommunityRuntime(queryClient).serverEject, (state) => !!serverId && state.flushedServerIds.has(serverId))

  useEffect(() => {
    if (!serverId || !completed) return
    const routeHref = (applicationNavigation ? readCommunityApplicationPathname() : null) ?? nextPathnameRef.current

    runAuthoritativeServerEject({
      serverId, servers: list.servers, isSuccess: list.isSuccess, isFetching: list.isFetching,
      consumeVoluntaryLeave: (id) => consumeVoluntaryLeave(queryClient, id), clearLastChannel, toast, accountId: currentUser.id, routeHref,
      replace: (destination) => router.replace(destination),
    })
  }, [applicationNavigation, completed, currentUser.id, nextPathnameRef, queryClient, router, serverId, list.servers, list.isSuccess, list.isFetching])

  return null
}
