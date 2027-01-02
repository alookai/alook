"use client"

import { useCallback, useContext, useMemo, useState } from "react"
import {
  community_shell_sidebar_pin_conversation_failed,
} from "#paraglide/messages/community_shell_sidebar_pin_conversation_failed"
import {
  community_shell_sidebar_unpin_conversation_failed,
} from "#paraglide/messages/community_shell_sidebar_unpin_conversation_failed"
import { QueryClientContext } from "@tanstack/react-query"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { overlayLoad } from "@/lib/overlay-load"
import { startChannelSwitchTimer } from "@/lib/community/navigation/channel-switch-telemetry"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { dmHref, resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { DmFollowingBotsProvider } from "@/components/community/channels/channel-following-bots"
import { useDms } from "@/hooks/community/use-dms"
import { usePinDm } from "@/hooks/community/mutations/dm"
import { useFriends, useFriendsPresence } from "@/hooks/community/use-friends"
import { useRegisterCreateGroupDmDialog } from "@/hooks/community/use-community-dialog-triggers"
import { useInboxUnreads } from "@/hooks/community/use-inbox"
import { useRouteChannelProjection } from "@/lib/community-db/projections"
import type { DM } from "@/lib/community/models/people"
import { toastApiError } from "@/lib/api/client"

const createGroupDmDialogLazy = createPreloadableLazy(
  () => import("@/components/community/channels/dm/create-group-dm-dialog")
    .then((module) => module.CreateGroupDmDialog),
)
const createBotSheetLazy = createPreloadableLazy(
  () => import("@/components/community/bots/create-bot-sheet").then((module) => module.CreateBotSheet),
)

export function MeSidebar({ pathname, routeCommitted }: { pathname: string; routeCommitted: boolean }) {
  const communityRuntime = useCommunityRuntime()
  const main = resolveCommunityModulePlan(pathname).main

  const onShowMachines = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/machines")
  }, [communityRuntime.ui])

  return (
    <MeDmSidebar
      pathname={pathname}
      routeCommitted={routeCommitted}
      routeDmId={main.kind === "dm" ? main.dmId : null}
      onShowMachines={onShowMachines}
    />
  )
}

function MeDmSidebar({
  pathname,
  routeCommitted,
  routeDmId,
  onShowMachines,
}: {
  pathname: string
  routeCommitted: boolean
  routeDmId: string | null
  onShowMachines: () => void
}) {
  const queryClient = useContext(QueryClientContext)
  const communityRuntime = useCommunityRuntime()
  const {
    dms,
    isDisplayReady,
    isInitialError: initialError,
    error: dmsError,
    isFetching,
    refetch,
  } = useDms()
  const { blocked } = useFriends({ enabled: false })
  const dmsLoading = !isDisplayReady && !initialError
  const friendRequestCount = useInboxUnreads().friendRequests.length
  const routeChannel = useRouteChannelProjection(routeDmId)
  const parentRouteChannel = useRouteChannelProjection(
    routeChannel?.serverId === null ? routeChannel.parentChannelId : null,
  )
  const currentChannelId = routeChannel?.serverId === null
    && routeChannel.parentChannelId
    && parentRouteChannel?.type === "group_dm"
    ? routeChannel.parentChannelId
    : routeDmId

  useFriendsPresence(routeCommitted)

  const machinesActive = pathname === "/c/me/machines"
  const privacyActive = pathname === "/c/me/privacy"
  const scheduleActive = pathname === "/c/me/schedule"
  const botsActive = pathname === "/c/me/bots"
  const friendsActive = pathname === "/c/me/friends"

  const enterDm = useCallback((id: string) => {
    const href = dmHref(id)
    if (pathname !== href) startChannelSwitchTimer(queryClient, "dm", id, { kind: "dm" })
    communityRuntime.ui.get().uiHandlers.navigatePath?.(href)
  }, [communityRuntime.ui, pathname, queryClient])

  const onShowFriends = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/friends")
  }, [communityRuntime.ui])

  const onNewFriend = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/friends?tab=new")
  }, [communityRuntime.ui])

  const onShowBots = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/bots")
  }, [communityRuntime.ui])

  const onShowPrivacy = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/privacy")
  }, [communityRuntime.ui])

  const onShowSchedule = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/schedule")
  }, [communityRuntime.ui])

  const blockedUserIds = useMemo(
    () => new Set(blocked.map((b) => b.userId ?? b.id)),
    [blocked],
  )

  const [createGroupOpen, setCreateGroupOpen] = useState(false)
  const [createBotOpen, setCreateBotOpen] = useState(false)
  const pinDm = usePinDm()
  const handleTogglePinDm = useCallback((dm: DM) => {
    const nextPinned = !dm.pinnedAt
    pinDm.mutate(
      { channelId: dm.id, pinned: nextPinned },
      {
        onError: (error) =>
          toastApiError(
            error,
            nextPinned
              ? community_shell_sidebar_pin_conversation_failed()
              : community_shell_sidebar_unpin_conversation_failed(),
          ),
      },
    )
  }, [pinDm])
  const retryDms = useCallback(() => { void refetch({ cancelRefetch: false }) }, [refetch])
  const openCreateGroup = useCallback(() => setCreateGroupOpen(true), [])
  useRegisterCreateGroupDmDialog(openCreateGroup)
  const openCreateBot = useCallback(() => setCreateBotOpen(true), [])

  return (
    <DmFollowingBotsProvider enabled={routeCommitted && isDisplayReady && dms.length > 0}>
      <DmSidebar
        dms={dms}
        activeDm={currentChannelId}
        blockedUserIds={blockedUserIds}
        loading={dmsLoading}
        loadError={initialError ? { retrying: isFetching, onRetry: retryDms, error: dmsError } : undefined}
        onPickDm={enterDm}
        onTogglePinDm={handleTogglePinDm}
        onCreateGroupDm={openCreateGroup}
        onNewFriend={onNewFriend}
        onNewBot={openCreateBot}
        onShowFriends={onShowFriends}
        friendRequestCount={friendRequestCount}
        onShowMachines={onShowMachines}
        onShowBots={onShowBots}
        onShowPrivacy={onShowPrivacy}
        onShowSchedule={onShowSchedule}
        privacyActive={privacyActive}
        scheduleActive={scheduleActive}
        friendsActive={friendsActive}
        machinesActive={machinesActive}
        botsActive={botsActive}
      />
      {createGroupOpen && (
        <createGroupDmDialogLazy.Component
          loadControl={overlayLoad(() => setCreateGroupOpen(false))}
          open
          onOpenChange={setCreateGroupOpen}
          onCreated={(conversation) => enterDm(conversation.id)}
        />
      )}
      {createBotOpen && (
        <createBotSheetLazy.Component
          loadControl={overlayLoad(() => setCreateBotOpen(false))}
          open
          onOpenChange={setCreateBotOpen}
        />
      )}
    </DmFollowingBotsProvider>
  )
}
