"use client"

import { useCallback, useLayoutEffect } from "react"
import * as m from "#paraglide/messages"
import { useCreateAtom } from "@tanstack/react-store"
import type { QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
import { SERVER_ERROR_MAP } from "@/lib/community/servers/server-error-map"
import { communityServerId } from "@/lib/community/navigation/community-route"
import {
  consumeVoluntaryLeave,
  markVoluntaryLeave,
  pickPostEjectDestination,
} from "@/lib/community/channels/eject-server"
import { readCommunityServerRailServers } from "@/lib/community-db/server-rail"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import type { NavigationServer } from "@/lib/community/models/navigation"
import type { CommunityNavigationController } from "@/contexts/community/route-frame"
import { useLeaveServer } from "@/hooks/community/mutations"

export function useServerLeaveAction({
  serverId,
  navigation,
  queryClient,
  communityDb,
  fallbackServers,
  cancelPendingNavigation,
  replace,
}: {
  serverId: string
  navigation: CommunityNavigationController
  queryClient: QueryClient
  communityDb: CommunityDbRegistry | null
  fallbackServers: readonly NavigationServer[]
  cancelPendingNavigation: () => void
  replace: (destination: string) => void
}) {
  const { mutate: leaveServerMutate } = useLeaveServer()
  const stateAtom = useCreateAtom<{
    mounted: boolean
    navigation: CommunityNavigationController
  }>({
    mounted: true,
    navigation,
  })
  useLayoutEffect(() => {
    stateAtom.set((current) => ({ ...current, mounted: true }))
    return () => {
      stateAtom.set((current) => ({ ...current, mounted: false }))
    }
  }, [stateAtom])
  useLayoutEffect(() => {
    stateAtom.set((current) => ({ ...current, navigation }))
  }, [navigation, stateAtom])

  return useCallback(() => {
    const isUiCurrent = stateAtom.get().navigation.captureIntent()
    const assertUi = () => {
      if (!stateAtom.get().mounted || !isUiCurrent()) {
        throw new DOMException("Retired leave intent", "AbortError")
      }
    }
    markVoluntaryLeave(queryClient, serverId)
    leaveServerMutate(
      { serverId },
      {
        onSuccess: () => {
          const { mounted, navigation: currentNavigation } = stateAtom.get()
          if (mounted && isUiCurrent()) toast(m.community_shell_rail_left_server())
          if (!mounted) return
          const activeHref = currentNavigation.navigationPending
            ? currentNavigation.pendingHref ?? ""
            : currentNavigation.publishedHref ?? (typeof window !== "undefined" ? window.location.pathname : "")
          if (communityServerId(activeHref) === serverId) {
            const remaining = communityDb ? readCommunityServerRailServers(communityDb) : fallbackServers
            cancelPendingNavigation()
            replace(pickPostEjectDestination(remaining, serverId))
          }
        },
        onError: (error) => {
          consumeVoluntaryLeave(queryClient, serverId)
          toastApiError(error, m.community_shell_rail_leave_server_failed(), {
            assertActive: assertUi,
            map: SERVER_ERROR_MAP,
          })
        },
      },
    )
  }, [cancelPendingNavigation, communityDb, fallbackServers, leaveServerMutate, queryClient, replace, serverId, stateAtom])
}
