"use client"
import { useCommunityRuntime } from "@/stores/community/runtime"

import { dmHref, normalizeCommunityHref, resolveCommunityModulePlan, workThreadHref, workThreadsHref } from "@/lib/community/navigation/community-route"
import { clearLastWorkThreadId, setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import dynamic from "next/dynamic"
import { Activity, useCallback, useMemo, useState } from "react"
import { useCommunityRouteFrame } from "./community-route-context"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { DmFollowingBotsProvider } from "@/components/community/channels/channel-following-bots"
import { WorkThreadsSidebar } from "@/components/community/work/work-threads-sidebar"

const CreateBotSheet = dynamic(
  () => import("@/components/community/bots/create-bot-sheet").then((m) => m.CreateBotSheet),
  { ssr: false, loading: () => null },
)

const CreateGroupDmDialog = dynamic(
  () => import("@/components/community/channels/dm/create-group-dm-dialog").then((m) => m.CreateGroupDmDialog),
  { ssr: false, loading: () => null },
)
import { useDms } from "@/hooks/community/use-dms"
import { usePinDm } from "@/hooks/community/mutations/dm"
import { useFriends, useFriendsPresence } from "@/hooks/community/use-friends"
import { useInboxUnreads } from "@/hooks/community/use-inbox"
import { useRouteChannelProjection } from "@/lib/community-db/projections"
import type { DM } from "@/lib/community/models/people"
import { toastApiError } from "@/lib/api/client"

export function DmSidebarSlot({ visible = true, href, routeCommitted = true }: { visible?: boolean; href?: string; routeCommitted?: boolean }) {
  const { frame } = useCommunityRouteFrame()
  const target = normalizeCommunityHref(href ?? frame.href)
  const inMe = target.scope.kind === "me"
  const [visitedMe, setVisitedMe] = useState(inMe)
  if (inMe && !visitedMe) setVisitedMe(true)
  if (!inMe && !visitedMe) return null
  return <Activity mode={inMe && visible ? "visible" : "hidden"}><MeSidebar pathname={target.pathname} routeCommitted={routeCommitted} /></Activity>
}

function MeSidebar({ pathname, routeCommitted }: { pathname: string; routeCommitted: boolean }) {
  const communityRuntime = useCommunityRuntime()
  const {
    dms,
    isDisplayReady,
    isInitialError: initialError,
    isFetching,
    refetch,
  } = useDms()
  const { blocked } = useFriends({ enabled: false })
  const dmsLoading = !isDisplayReady && !initialError
  const friendRequestCount = useInboxUnreads().friendRequests.length
  const main = resolveCommunityModulePlan(pathname).main
  const routeDmId = main.kind === "dm" ? main.dmId : null
  const routeThreadId = main.kind === "work-thread" ? main.channelId : null
  const routeIsThreads = main.kind === "work-threads" || main.kind === "work-thread"
  const routeChannel = useRouteChannelProjection(routeDmId)
  const currentChannelId = routeChannel?.serverId === null && routeChannel.parentChannelId
    ? routeChannel.parentChannelId
    : routeDmId

  // Seed online friends into the global profile map. The endpoint is a subset
  // of the full WS audience, so it only patches the ids it explicitly returns.
  useFriendsPresence(routeCommitted)

  const machinesActive = pathname === "/c/me/machines"
  const privacyActive = pathname === "/c/me/privacy"
  const scheduleActive = pathname === "/c/me/schedule"
  const botsActive = pathname === "/c/me/bots"
  const friendsActive = pathname === "/c/me/friends"

  // Navigation is intentionally read-neutral. The visible-row observer owns
  // both optimistic clearing and the durable cursor write.
  const enterDm = useCallback((id: string) => {
    communityRuntime.ui.get().uiHandlers.navigatePath?.(dmHref(id))
  }, [communityRuntime.ui])

  const enterWorkThread = useCallback((id: string) => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.(workThreadHref(id))
  }, [communityRuntime.ui])

  const handleDeletedActiveThread = useCallback((nextChannelId: string | null) => {
    if (nextChannelId) setLastWorkThreadId(nextChannelId)
    else clearLastWorkThreadId()
    communityRuntime.ui.actions.setCurrentChannelId(null)
    const targetHref = nextChannelId ? workThreadHref(nextChannelId) : workThreadsHref()
    const handlers = communityRuntime.ui.get().uiHandlers
    if (handlers.replacePath) handlers.replacePath(targetHref)
    else handlers.navigatePath?.(targetHref)
  }, [communityRuntime.ui])

  const onShowFriends = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/friends")
  }, [communityRuntime.ui])

  const onNewFriend = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/friends?tab=new")
  }, [communityRuntime.ui])

  const onShowMachines = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/machines")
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
    <DmFollowingBotsProvider enabled={routeCommitted && isDisplayReady && dms.length > 0}>
      <DmSidebar
        dms={dms}
        activeDm={currentChannelId}
        blockedUserIds={blockedUserIds}
        loading={dmsLoading}
        loadError={initialError ? { retrying: isFetching, onRetry: retryDms } : undefined}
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
