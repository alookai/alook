"use client"

import { useEffect } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { useCommunityApplicationPathname } from "@/hooks/community/use-community-application-location"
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
  const pathname = useCommunityApplicationPathname()
  const router = useRouter()
  const currentUser = useCurrentUser()
  const queryClient = useQueryClient()
  const list = useServers()
  const serverId = communityServerId(pathname)
  const completed = useSelector(getCommunityRuntime(queryClient).serverEject, (state) => !!serverId && state.flushedServerIds.has(serverId))

  useEffect(() => {
    if (!serverId || !completed) return

    runAuthoritativeServerEject({
      serverId, servers: list.servers, isSuccess: list.isSuccess, isFetching: list.isFetching,
      consumeVoluntaryLeave: (id) => consumeVoluntaryLeave(queryClient, id), clearLastChannel, toast, accountId: currentUser.id, routeHref: pathname,
      replace: (destination) => router.replace(destination),
    })
  }, [completed, currentUser.id, pathname, queryClient, router, serverId, list.servers, list.isSuccess, list.isFetching])

  return null
}
