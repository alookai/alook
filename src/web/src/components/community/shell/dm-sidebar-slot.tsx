"use client"
import { useCommunityRuntime } from "@/stores/community/runtime"

import { dmHref, normalizeCommunityHref, resolveCommunityModulePlan, workThreadHref, workThreadsHref } from "@/lib/community/navigation/community-route"
import { Activity, lazy, Suspense, useCallback, useMemo, useState } from "react"
import { useCommunityRouteFrame } from "./community-route-context"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { DmFollowingBotsProvider } from "@/components/community/channels/channel-following-bots"
import { CreateGroupDmDialog } from "@/components/community/channels/dm/create-group-dm-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"

const WorkThreadsSidebar = lazy(() =>
  import("@/components/community/work/work-threads-sidebar").then((mod) => ({ default: mod.WorkThreadsSidebar })),
)

function WorkThreadsSidebarSkeleton() {
  return (
    <aside
      data-testid="work-threads-sidebar-skeleton"
      aria-label="Loading work threads"
      aria-busy={true}
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 px-2 pt-2 pb-4"
    >
      <div className="flex flex-col gap-1">
        <Skeleton className="h-5 w-16 rounded" />
        <Skeleton className="h-7.5 w-full rounded-md" />
        <Skeleton className="h-7.5 w-full rounded-md" />
        <Skeleton className="h-7.5 w-full rounded-md" />
      </div>
      <div className="flex flex-col gap-1">
        <Skeleton className="h-5 w-14 rounded" />
        <Skeleton className="h-7.5 w-full rounded-md" />
        <Skeleton className="h-7.5 w-full rounded-md" />
      </div>
    </aside>
  )
}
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
  const routeForcesDms =
    main.kind === "dm"
    || pathname === "/c/me/friends"
    || pathname === "/c/me/machines"
    || pathname === "/c/me/bots"
    || pathname === "/c/me/privacy"
    || pathname === "/c/me/schedule"
  const [rememberedTab, setRememberedTab] = useState<"dms" | "threads">(routeIsThreads ? "threads" : "dms")
  const [lastPathname, setLastPathname] = useState(pathname)
  const [tabOverride, setTabOverride] = useState<{ pathname: string; tab: "dms" | "threads" } | null>(null)
  if (lastPathname !== pathname) {
    setLastPathname(pathname)
    setTabOverride(null)
    if (routeIsThreads && rememberedTab !== "threads") {
      setRememberedTab("threads")
    } else if (routeForcesDms && rememberedTab !== "dms") {
      setRememberedTab("dms")
    }
  }
  const homeTab: "dms" | "threads" = tabOverride?.pathname === pathname
    ? tabOverride.tab
    : routeIsThreads
      ? "threads"
      : routeForcesDms
        ? "dms"
        : rememberedTab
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
    communityRuntime.ui.actions.setCurrentChannelId(null)
    const targetHref = nextChannelId ? workThreadHref(nextChannelId) : workThreadsHref()
    const handlers = communityRuntime.ui.get().uiHandlers
    if (handlers.replacePath) handlers.replacePath(targetHref)
    else handlers.navigatePath?.(targetHref)
  }, [communityRuntime.ui])

  const handleHomeTabChange = useCallback((nextTab: string) => {
    const tab = nextTab === "threads" ? "threads" : "dms"
    setRememberedTab(tab)
    setTabOverride({ pathname, tab })
    if (tab === "threads" && !routeIsThreads && pathname !== "/c/me") {
      communityRuntime.ui.actions.setCurrentChannelId(null)
      communityRuntime.ui.get().uiHandlers.navigatePath?.(workThreadsHref())
    }
  }, [communityRuntime.ui, pathname, routeIsThreads])

  const onShowFriends = useCallback(() => {
    communityRuntime.ui.actions.setCurrentChannelId(null)
    communityRuntime.ui.get().uiHandlers.navigatePath?.("/c/me/friends")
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

  const sidebar = useCallback(() => (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-2 pt-3 pb-1">
        <Tabs value={homeTab} onValueChange={handleHomeTabChange} className="w-full">
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="dms" className="w-full text-xs">DMs</TabsTrigger>
            <TabsTrigger value="threads" className="w-full text-xs">Threads</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>
      {homeTab === "threads" ? (
        <Suspense fallback={<WorkThreadsSidebarSkeleton />}>
          <WorkThreadsSidebar
            activeChannelId={routeThreadId}
            onSelectThread={enterWorkThread}
            onDeletedActiveThread={handleDeletedActiveThread}
          />
        </Suspense>
      ) : (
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
        </DmFollowingBotsProvider>
      )}
    </div>
  ), [routeCommitted, isDisplayReady, dms, currentChannelId, dmsLoading, initialError, isFetching, retryDms, blockedUserIds, enterDm, enterWorkThread, handleDeletedActiveThread, handleHomeTabChange, handleTogglePinDm, homeTab, openCreateGroup, createGroupOpen, onShowFriends, friendRequestCount, onShowMachines, onShowBots, onShowPrivacy, onShowSchedule, privacyActive, scheduleActive, friendsActive, machinesActive, botsActive, routeThreadId])

  return sidebar()
}
