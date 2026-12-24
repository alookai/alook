"use client"

import { useCallback, useMemo, useState } from "react"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { dmHref, resolveCommunityModulePlan, workThreadHref, workThreadsHref } from "@/lib/community/navigation/community-route"
import { clearLastWorkThreadId, setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { DmFollowingBotsProvider } from "@/components/community/channels/channel-following-bots"
import { CreateBotSheet } from "@/components/community/bots/create-bot-sheet"
import { CreateGroupDmDialog } from "@/components/community/channels/dm/create-group-dm-dialog"
import { WorkThreadsSidebar } from "@/components/community/work/work-threads-sidebar"
import { useDms } from "@/hooks/community/use-dms"
import { usePinDm } from "@/hooks/community/mutations/dm"
import { useFriends, useFriendsPresence } from "@/hooks/community/use-friends"
import { useInboxUnreads } from "@/hooks/community/use-inbox"
import { useRouteChannelProjection } from "@/lib/community-db/projections"
import type { DM } from "@/lib/community/models/people"
import { toastApiError } from "@/lib/api/client"

export function MeSidebar({ pathname, routeCommitted }: { pathname: string; routeCommitted: boolean }) {
  const communityRuntime = useCommunityRuntime()
  const main = resolveCommunityModulePlan(pathname).main
  const routeThreadId = main.kind === "work-thread" ? main.channelId : null
  const routeIsThreads = main.kind === "work-threads" || main.kind === "work-thread"

  const enterWorkThread = useCallback((id: string) => {
    const href = workThreadHref(id)
    if (id !== "new" && pathname !== href) {
      startAnalyticsTimer("nav", "channel.switch", { surface: "workbench", matchId: id })
    }
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.(href)
  }, [communityRuntime.ui, pathname])

  const handleDeletedActiveThread = useCallback((nextChannelId: string | null) => {
    if (nextChannelId) setLastWorkThreadId(nextChannelId)
    else clearLastWorkThreadId()
    communityRuntime.ui.actions.setCurrentChannelId(null)
    const targetHref = nextChannelId ? workThreadHref(nextChannelId) : workThreadsHref()
    const handlers = communityRuntime.ui.get().uiHandlers
    if (handlers.replacePath) handlers.replacePath(targetHref)
    else handlers.navigatePath?.(targetHref)
  }, [communityRuntime.ui])

  const onShowMachines = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/machines")
  }, [communityRuntime.ui])

  if (routeIsThreads) {
    return (
      <WorkThreadsSidebar
        activeChannelId={routeThreadId}
        onSelectThread={enterWorkThread}
        onDeletedActiveThread={handleDeletedActiveThread}
        onOpenMachines={onShowMachines}
      />
    )
  }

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
  const currentChannelId = routeChannel?.serverId === null && routeChannel.parentChannelId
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
    if (pathname !== href) startAnalyticsTimer("nav", "channel.switch", { surface: "dm", matchId: id })
    communityRuntime.ui.get().uiHandlers.navigatePath?.(href)
  }, [communityRuntime.ui, pathname])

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
      { onError: (error) => toastApiError(error, nextPinned ? "Failed to pin conversation" : "Failed to unpin conversation") },
    )
  }, [pinDm])
  const retryDms = useCallback(() => { void refetch({ cancelRefetch: false }) }, [refetch])
  const openCreateGroup = useCallback(() => setCreateGroupOpen(true), [])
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
        <CreateGroupDmDialog
          open
          onOpenChange={setCreateGroupOpen}
          onCreated={(conversation) => enterDm(conversation.id)}
        />
      )}
      {createBotOpen && (
        <CreateBotSheet
          open
          onOpenChange={setCreateBotOpen}
        />
      )}
    </DmFollowingBotsProvider>
  )
}
