"use client"

import { useCallback, useLayoutEffect, useRef } from "react"
import {
  community_shell_sidebar_leave_thread_failed,
} from "#paraglide/messages/community_shell_sidebar_leave_thread_failed"
import { useCreateAtom } from "@tanstack/react-store"
import { toastApiError } from "@/lib/api/client"
import { channelHref, resolveCommunityModulePlan, serverRootHref } from "@/lib/community/navigation/community-route"
import { channelMembershipKey } from "@/lib/community-db/schema"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import type { CommunityNavigationController } from "@/contexts/community/route-frame"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import { useLeaveSidebarThread } from "@/hooks/community/use-thread-participants"
import { usePinThread } from "@/hooks/community/mutations"

export function useSidebarThreadLeaveAction({
  serverId,
  viewerUserId,
  navigation,
  communityDb,
  cancelPendingNavigation,
  replace,
}: {
  serverId: string
  viewerUserId: string
  navigation: CommunityNavigationController
  communityDb: CommunityDbRegistry | null
  cancelPendingNavigation: () => void
  replace: (destination: string) => void
}) {
  const { mutateAsync: leaveThreadMutateAsync } = useLeaveSidebarThread()
  const { mutateAsync: pinThreadMutateAsync } = usePinThread()
  const pendingIdsRef = useRef<Set<string>>(new Set())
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

  return useCallback((thread: ForumSidebarThread) => {
    if (pendingIdsRef.current.has(thread.id)) return
    pendingIdsRef.current.add(thread.id)

    const isUiCurrent = stateAtom.get().navigation.captureIntent()
    const assertUi = () => {
      if (!stateAtom.get().mounted || !isUiCurrent()) {
        throw new DOMException("Retired leave intent", "AbortError")
      }
    }
    const navigateParentIfViewing = () => {
      const { mounted, navigation: currentNavigation } = stateAtom.get()
      if (!mounted || !isUiCurrent()) return
      const activeHref = currentNavigation.navigationPending
        ? currentNavigation.pendingHref ?? ""
        : currentNavigation.publishedHref ?? (typeof window !== "undefined" ? window.location.pathname : "")
      const plan = resolveCommunityModulePlan(activeHref)
      if (
        plan.main.kind === "server-conversation"
        && plan.main.serverId === serverId
        && plan.main.leafId === thread.id
      ) {
        cancelPendingNavigation()
        replace(thread.parentChannelId ? channelHref(serverId, thread.parentChannelId) : serverRootHref(serverId))
      }
    }

    const membershipId = channelMembershipKey(thread.id, viewerUserId, "notify")
    const pinnedOnly = Boolean(
      thread.pinnedAt
      && communityDb
      && !communityDb.collections.channelMemberships.has(membershipId),
    )

    void Promise.resolve()
      .then(async () => {
        if (pinnedOnly) {
          await pinThreadMutateAsync({
            channelId: thread.id,
            serverId,
            parentChannelId: thread.parentChannelId,
            pinned: false,
          })
          return
        }
        await leaveThreadMutateAsync({
          channelId: thread.id,
          serverId,
          userId: viewerUserId,
        })
      })
      .then(
        () => {
          navigateParentIfViewing()
        },
        (error) => {
          toastApiError(error, community_shell_sidebar_leave_thread_failed(), assertUi)
        },
      )
      .finally(() => {
        pendingIdsRef.current.delete(thread.id)
      })
  }, [cancelPendingNavigation, communityDb, leaveThreadMutateAsync, pinThreadMutateAsync, replace, serverId, stateAtom, viewerUserId])
}
