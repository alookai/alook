"use client"

import { useCommunityWsStore } from "@/stores/community/ws"
import { communityScopeAllowsAccess } from "@/stores/community/ws-store"
import { normalizeTabRouteKey } from "@/lib/community/navigation/tab-route-key"
import { MobilePage } from "./mobile-page"
import { desktopSlotId, useDesktopSlotId, useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { DESKTOP_HOME_ID } from "@/lib/community/navigation/desktop-tabs-store"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { ViewRecovery } from "@/lib/view-recovery"
import { memo, useCallback, useMemo, useRef, useState, type RefObject } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"
import type { MobileEntryMotion } from "@/contexts/community/mobile-page-motion"
import { useSurfaceContinuityMotion } from "@/hooks/use-surface-continuity-motion"
import { ChannelSidebarSkeleton } from "@/components/community/channels/sidebar/channel-sidebar"
import { DmSidebarSkeleton } from "@/components/community/channels/dm/dm-sidebar-skeleton"
import { CommunityChunkErrorBoundary } from "./community-chunk-error-boundary"
import { CommunitySessionPendingFrame } from "./community-session-pending-frame"
import { CommunityPendingFrame } from "./community-pending-frame"
import { CommunityModuleRoute } from "./community-module-route"
import { resolveCommunityModulePlan, workThreadsHref } from "@/lib/community/navigation/community-route"
import { ServerRail } from "./rail/server-rail"
import { useCommunityRailHrefs } from "./rail/use-community-rail-hrefs"
import { ActiveSessionsRailCounter } from "./rail/active-sessions-rail-counter"
import { DaemonUpdateRailAlert } from "./rail/daemon-update-rail-alert"
import { GentleRemindersRailAlert } from "./rail/gentle-reminders-rail-alert"
import { OfflineMachineRailAlert } from "./rail/offline-machine-rail-alert"
import { UserBar } from "./user-bar/user-bar"
import { LazyInboxPopover } from "./inbox/community-inbox-popover-lazy"
import { InboxDockTrigger } from "./inbox/inbox-dock-trigger"
import { ShellFrameOverlays } from "./shell-frame-overlays"
import { CommunityShellLayout } from "./community-shell-layout"
import { DmSidebarSlot } from "./dm-sidebar-slot"
import { FocusedTabSubscriptions } from "@/hooks/community/focused-tab-subscriptions"
import { ServerSidebarSlot } from "./server-sidebar-slot"
import { LazyProfileCard } from "../social/profile-card-lazy"
import type { Breakpoint } from "@/hooks/use-mobile"
import type { CommunityCheckpointPlan } from "@/lib/community/navigation/community-route"
import type { ShellFrameProps } from "./shell-frame-types"
import type { useShellRailController } from "./rail/use-shell-rail-controller"
import type { useShellProfileController } from "./user-bar/use-shell-profile-controller"
import type { useShellInboxController } from "./inbox/use-shell-inbox-controller"
import type { useShellDaemonUpdateController } from "./user-bar/use-shell-daemon-update-controller"
import type { UserBarExtensionState } from "./user-bar/user-bar-extension-state"
import { resolveCommunityUserBarClearancePx } from "./shell-frame-geometry"
import type { OpenProfile } from "../social/profile-types"
import { useRunningOwnedBots } from "@/hooks/community/use-running-owned-bots"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { usePreloadServerThemePacks } from "@/hooks/use-preload-server-theme-packs"
import { useServerThemeScope } from "@/lib/theme/theme-scope"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { sortDmsByActivity } from "@/lib/community/channels/dm-order"
import { getLoadedDmRoute } from "./dm-route-cache"
import { DesktopChatPane } from "./desktop-tabs/desktop-chat-pane"
import { LazyTaskDetailSheet } from "../tasks/lazy-task-detail-sheet"

const LazyDmRoute = createPreloadableLazy(
  () => import("./community-me-routes-bundle").then(m => m.DmRoute),
  undefined, { view: ViewRecovery },
).Component

function DmRouteSlot({ fallback, ...props }: {
  fallback: React.ReactNode
  dmId: string
  targetHref?: string
  routeCommitted?: boolean
}) {
  const [SyncedDmRoute] = useState(() => getLoadedDmRoute())
  if (SyncedDmRoute) return <SyncedDmRoute {...props} />
  return <LazyDmRoute loadControl={{ fallback, scope: props.targetHref }} {...props} />
}

const HOME_NAV_ORDER: Record<string, number> = {
  friends: 0,
  machines: 1,
  bots: 2,
  schedule: 3,
  privacy: 4,
}
const SURFACE_SCOPE_STRIDE = 10_000

function resolveMainSurfaceKey(
  targetHref: string,
  modulePlan: ReturnType<typeof resolveCommunityModulePlan>,
  communityDb: CommunityDbRegistry | null,
): string {
  const { main } = modulePlan
  if (main.kind === "server-conversation") {
    const leaf = communityDb?.collections.channels.get(main.leafId)
    const targetChannelId = leaf?.parentChannelId ?? main.leafId
    return `server-conversation:${main.serverId}:${targetChannelId}`
  }
  if (main.kind === "dm") {
    const leaf = communityDb?.collections.channels.get(main.dmId)
    const targetDmId = leaf?.parentChannelId ?? main.dmId
    return `dm:${targetDmId}`
  }
  return targetHref.split("?")[0] ?? targetHref
}

function resolveMainSurfaceOrderIndex(
  modulePlan: ReturnType<typeof resolveCommunityModulePlan>,
  sidebarRailOrderIndex: number,
  communityDb: CommunityDbRegistry | null,
): number | undefined {
  const { main } = modulePlan
  if (main.kind in HOME_NAV_ORDER) {
    return HOME_NAV_ORDER[main.kind]
  }
  if (main.kind === "dm") {
    if (!communityDb) return undefined
    const leaf = communityDb.collections.channels.get(main.dmId)
    const targetDmId = leaf?.parentChannelId ?? main.dmId
    const dms = sortDmsByActivity(
      Array.from(communityDb.collections.channels.values())
        .filter((channel) => channel.type === "dm" || channel.type === "group_dm")
        .map((channel) => ({
          id: channel.id,
          activityAt: channel.lastMessageAt ?? channel.createdAt ?? undefined,
          pinnedAt: channel.pinnedAt ?? null,
        })),
    )
    const dmIndex = dms.findIndex((dm) => dm.id === targetDmId)
    return dmIndex >= 0 ? 5 + dmIndex : undefined
  }
  if (main.kind === "server-conversation") {
    if (!communityDb) return undefined
    const scopeRank = sidebarRailOrderIndex >= 0 ? sidebarRailOrderIndex + 1 : 1
    const leaf = communityDb.collections.channels.get(main.leafId)
    const targetChannelId = leaf?.parentChannelId ?? main.leafId
    const byCategory = new Map<string | null, Array<{ id: string; position: number }>>()
    for (const channel of communityDb.collections.channels.values()) {
      if (channel.serverId !== main.serverId || channel.type === "thread") continue
      const bucket = byCategory.get(channel.categoryId) ?? []
      bucket.push({ id: channel.id, position: channel.position })
      byCategory.set(channel.categoryId, bucket)
    }
    const orderedIds: string[] = []
    const categories = Array.from(communityDb.collections.categories.values())
      .filter((category) => category.serverId === main.serverId)
      .sort((a, b) => a.position - b.position)
    for (const category of categories) {
      const bucket = byCategory.get(category.id)
      if (!bucket) continue
      bucket.sort((a, b) => a.position - b.position)
      for (const channel of bucket) orderedIds.push(channel.id)
    }
    const uncategorized = byCategory.get(null)
    if (uncategorized) {
      uncategorized.sort((a, b) => a.position - b.position)
      for (const channel of uncategorized) orderedIds.push(channel.id)
    }
    const channelIndex = orderedIds.indexOf(targetChannelId)
    return channelIndex >= 0 ? scopeRank * SURFACE_SCOPE_STRIDE + channelIndex : undefined
  }
  return undefined
}

export function resolveSidebarRailOrderIndex(
  targetSidebar: ReturnType<typeof resolveCommunityModulePlan>["sidebar"],
  isThreadsSidebar: boolean,
  servers: readonly { id: string }[] | undefined,
): number {
  if (targetSidebar.kind === "server") {
    const index = servers?.findIndex((server) => server.id === targetSidebar.serverId) ?? -1
    return index >= 0 ? index + 2 : -1
  }
  return isThreadsSidebar ? 1 : 0
}

type Props = Pick<ShellFrameProps, "sidebar" | "children" | "extraDialogs"> & {
  awaitingDesktopSlot?: boolean
  breakpoint: Breakpoint
  mobileMotionRef?: RefObject<MobileEntryMotion | null>
  routeCommitted?: boolean
  checkpoint: CommunityCheckpointPlan
  rail: ReturnType<typeof useShellRailController>
  profile: ReturnType<typeof useShellProfileController>
  inbox: ReturnType<typeof useShellInboxController>
  inboxOpening: boolean
  userBarExtension: UserBarExtensionState
  daemonUpdate: ReturnType<typeof useShellDaemonUpdateController>
  hasDocumentUpdate?: boolean
  onUserBarInboxOpenChange: (open: boolean) => void
  onUserBarOpenProfile: OpenProfile
  onUserBarOpenUpdate: () => void
  dismissUserBarExtension: () => void
}

export function ShellFrameView({
  awaitingDesktopSlot = false,
  breakpoint,
  mobileMotionRef,
  routeCommitted = true,
  checkpoint,
  sidebar,
  children,
  extraDialogs,
  rail,
  profile,
  inbox,
  inboxOpening,
  userBarExtension,
  daemonUpdate,
  hasDocumentUpdate = false,
  onUserBarInboxOpenChange,
  onUserBarOpenProfile,
  onUserBarOpenUpdate,
  dismissUserBarExtension,
}: Props) {
  const { surface } = checkpoint
  const slotId = useDesktopSlotId()
  const desktopTabs = useOptionalDesktopTabActions()
  const focused = slotId !== null || awaitingDesktopSlot
  const contentHref = checkpoint.main.kind === "keep" ? checkpoint.targetHref : checkpoint.main.href
  const modulePlan = resolveCommunityModulePlan(contentHref)
  const targetSidebar = modulePlan.sidebar
  const sidebarMotionRef = useRef<HTMLDivElement>(null)
  const mainMotionRef = useRef<HTMLDivElement>(null)
  const isThreadsSidebar = modulePlan.route === "me-threads" || modulePlan.route === "me-thread-detail"
  const sidebarSurfaceKey = targetSidebar.kind === "server"
    ? `server:${targetSidebar.serverId}`
    : isThreadsSidebar
      ? "threads"
      : "home"
  const sidebarRailOrderIndex = resolveSidebarRailOrderIndex(
    targetSidebar,
    isThreadsSidebar,
    rail.railProps.servers,
  )
  const communityDb = useOptionalCommunityDbRegistry()
  const activeServerId = targetSidebar.kind === "server" ? targetSidebar.serverId : null
  const activeRailServer = activeServerId
    ? rail.railProps.servers?.find((server) => server.id === activeServerId)
    : undefined
  const activeServerTheme = activeRailServer && activeRailServer.theme !== undefined
    ? activeRailServer.theme
    : activeServerId
      ? (communityDb?.collections.servers.get(activeServerId) as ({ theme?: string | null } | undefined))?.theme
      : undefined
  const serverThemeScope = useServerThemeScope(activeServerId, activeServerTheme)
  const joinedServerThemes = useMemo(
    () => rail.railProps.servers?.map((server) => server.theme),
    [rail.railProps.servers],
  )
  usePreloadServerThemePacks(joinedServerThemes)
  const mainKind = checkpoint.main.kind
  const mainHref = checkpoint.main.kind === "keep" ? "" : checkpoint.main.href
  const mainDmId = checkpoint.main.kind === "dm-route" ? checkpoint.main.dmId : ""
  const mainModule = checkpoint.main.kind === "module-route" ? checkpoint.main.module : null
  const mainSurfaceKey = resolveMainSurfaceKey(checkpoint.targetHref, modulePlan, communityDb)
  const mainOrderIndex = breakpoint === "desktop"
    ? resolveMainSurfaceOrderIndex(modulePlan, sidebarRailOrderIndex, communityDb)
    : undefined
  useSurfaceContinuityMotion({
    ref: sidebarMotionRef,
    surfaceKey: sidebarSurfaceKey,
    orderIndex: sidebarRailOrderIndex >= 0 ? sidebarRailOrderIndex : undefined,
    offsetPx: 12,
    durationMs: 220,
    startOpacity: 0.35,
    enabled: !focused && breakpoint !== "unknown" && checkpoint.sidebar.kind === "keep",
  })
  useSurfaceContinuityMotion({
    ref: mainMotionRef,
    surfaceKey: mainSurfaceKey,
    orderIndex: mainOrderIndex,
    offsetPx: 10,
    durationMs: 200,
    startOpacity: 0.4,
    enabled: breakpoint === "desktop" && mainKind !== "target-skeleton",
  })
  const { runningBots } = useRunningOwnedBots()
  const inboxActive = userBarExtension.active === "inbox"
  const inboxElement = useMemo(() => (
    inboxActive
      ? <LazyInboxPopover loadControl={{ dismiss: () => onUserBarInboxOpenChange(false) }} {...inbox.popoverProps} surface="extension" showBackdrop={breakpoint !== "desktop"} showHeaderTitle={false} />
      : null
  ), [breakpoint, inboxActive, inbox.popoverProps, onUserBarInboxOpenChange])
  const inboxBarElement = useMemo(() => (
    <InboxDockTrigger
      breakpoint={breakpoint}
      hasUnread={inbox.hasUnread}
      unreadCount={inbox.unreadCount}
      unreadCountPartial={inbox.unreadCountPartial}
      todoCount={inbox.todoCount}
      open={inboxActive}
      opening={inboxOpening}
      onPrefetch={inbox.onPrefetch}
      onOpenChange={onUserBarInboxOpenChange}
    />
  ), [
    breakpoint,
    inbox.hasUnread,
    inbox.onPrefetch,
    inbox.todoCount,
    inbox.unreadCount,
    inbox.unreadCountPartial,
    inboxActive,
    inboxOpening,
    onUserBarInboxOpenChange,
  ])
  const user = useMemo(() => ({
    id: profile.currentUser.id,
    name: profile.currentUser.name,
    avatar: profile.currentUser.avatar,
    runningBotCount: runningBots.length,
  }), [profile.currentUser.avatar, profile.currentUser.id, profile.currentUser.name, runningBots.length])
  const isInitial = breakpoint === "unknown"
  const profileInExtension = userBarExtension.active === "profile"
    && profile.profile?.data.userId === profile.currentUser.id
  const profileElement = useMemo(() => (
    profileInExtension && profile.profile ? (
      <LazyProfileCard
        loadControl={{ dismiss: profile.closeProfile }}
        data={profile.profile.data}
        x={profile.profile.x}
        y={profile.profile.y}
        bp={breakpoint}
        onClose={profile.closeProfile}
        onMessage={profile.profileMessage}
        isSelf
        onUpdateStatus={profile.updateOwnStatus}
        onOpenOwnerProfile={profile.openOwnerProfile}
        extension
      />
    ) : null
  ), [
    breakpoint,
    profile.closeProfile,
    profile.openOwnerProfile,
    profile.profile,
    profile.profileMessage,
    profile.updateOwnStatus,
    profileInExtension,
  ])
  const daemonUpdateHandlersRef = useLatestRef({
    open: onUserBarOpenUpdate,
    collapse: daemonUpdate.collapse,
    request: daemonUpdate.request,
  })
  const onRequestDaemonUpdate = useCallback(() => {
    void daemonUpdateHandlersRef.current.request()
  }, [daemonUpdateHandlersRef])
  const dismissSuspended = Boolean(
    profile.preview
    || profile.attachmentPreview
    || profile.activePage
    || profile.editingProfile,
  )
  const onRailDaemonUpdateOpenChange = useCallback((open: boolean) => {
    if (open) daemonUpdateHandlersRef.current.open()
    else daemonUpdateHandlersRef.current.collapse?.()
  }, [daemonUpdateHandlersRef])
  const daemonUpdateOpen = userBarExtension.active === "update" && !(breakpoint === "mobile" && surface === "detail")
  const userBarActiveExtension: "none" | "inbox" | "profile" =
    userBarExtension.active === "inbox" || userBarExtension.active === "profile"
      ? userBarExtension.active
      : "none"
  const userBarExtensionProp = useMemo(() => ({
    active: userBarActiveExtension,
    inbox: inboxElement,
    profile: profileElement,
    onDismiss: dismissUserBarExtension,
    dismissSuspended,
  }), [
    dismissSuspended,
    dismissUserBarExtension,
    inboxElement,
    profileElement,
    userBarActiveExtension,
  ])
  const userBarClearancePx = breakpoint === "unknown"
    ? undefined
    : resolveCommunityUserBarClearancePx(breakpoint)
  const main = useMemo(() => {
    const content = mainKind === "dm-route" ? (
      <CommunityChunkErrorBoundary
        resetKey={mainHref}
      >
        <DmRouteSlot key={profile.currentUser.id} dmId={mainDmId} targetHref={mainHref}
          fallback={<CommunityPendingFrame href={mainHref} reserveBackSlot={surface === "detail"} />}
          routeCommitted={routeCommitted} />
      </CommunityChunkErrorBoundary>
    ) : mainKind === "server-route" || (mainKind === "module-route" && mainModule) ? (
      <CommunityModuleRoute key={`${profile.currentUser.id}/${mainKind === "server-route"
        ? "server-route"
        : mainModule}`} href={mainHref} routeCommitted={routeCommitted} />
    ) : mainKind === "keep" ? children : (
      <CommunityPendingFrame href={checkpoint.targetHref} reserveBackSlot={surface === "detail"} />
    )
    const isMeDetail = mainKind !== "dm-route" && surface === "detail" && checkpoint.targetHref.startsWith("/c/me/")
    const meDetailParentPath = modulePlan.route === "me-thread-detail" ? workThreadsHref() : "/c/me"
    return isMeDetail
      ? <MobilePage key={modulePlan.route === "me-thread-detail" ? "me-thread-detail" : "me-detail"} parentPath={meDetailParentPath} desktopPassthrough>{content}</MobilePage>
      : content
  }, [children, checkpoint.targetHref, mainDmId, mainHref, mainKind, mainModule, modulePlan.route, profile.currentUser.id, routeCommitted, surface])
  const daemonUpdateMachines = daemonUpdate.update ? daemonUpdate.eligibleMachines : undefined
  const railFooter = useMemo(() => (
    <>
      <OfflineMachineRailAlert onOpenMachines={rail.onOpenMachines} />
      {daemonUpdate.update || hasDocumentUpdate ? (
        <DaemonUpdateRailAlert
          update={daemonUpdate.update}
          eligibleMachines={daemonUpdateMachines ?? []}
          open={daemonUpdateOpen}
          onOpenChange={onRailDaemonUpdateOpenChange}
          onRequestUpdate={onRequestDaemonUpdate}
          hasDocumentUpdate={hasDocumentUpdate}
        />
      ) : null}
      <GentleRemindersRailAlert onNavigate={rail.onOpenHref} />
      <ActiveSessionsRailCounter isWorkThreadsRoute={isThreadsSidebar} />
    </>
  ), [
    daemonUpdate.update,
    daemonUpdateMachines,
    daemonUpdateOpen,
    hasDocumentUpdate,
    isThreadsSidebar,
    onRailDaemonUpdateOpenChange,
    onRequestDaemonUpdate,
    rail.onOpenHref,
    rail.onOpenMachines,
  ])
  if (modulePlan.route === "community-root-redirect") {
    return <CommunitySessionPendingFrame pathname={contentHref}>{main}</CommunitySessionPendingFrame>
  }
  return (
    <>
      {focused && (
        <FocusedTabSubscriptions
          key={profile.currentUser.id}
          serverId={activeServerId}
          isThreadsRoute={isThreadsSidebar}
          routeCommitted={routeCommitted}
          accountId={profile.currentUser.id}
        />
      )}
      <CommunityShellLayout
      focused={focused}
      breakpoint={breakpoint}
      surface={surface}
      motionKey={checkpoint.targetHref}
      mobileMotionRef={mobileMotionRef}
      serverThemeScope={serverThemeScope}
      rail={(
        <ShellServerRail
          railProps={rail.railProps}
          breakpoint={breakpoint}
          bottomInset={userBarClearancePx}
          footer={railFooter}
        />
      )}
      preserveHiddenMobileModules
      sidebar={focused ? null : <>
        <div
          ref={sidebarMotionRef}
          hidden={checkpoint.sidebar.kind !== "keep"}
          inert={checkpoint.sidebar.kind !== "keep"}
          aria-hidden={checkpoint.sidebar.kind !== "keep" || undefined}
          className="flex min-h-0 flex-1 flex-col"
        >
          <DmSidebarSlot key={`dm-sidebar:${profile.currentUser.id}`} visible={checkpoint.sidebar.kind === "keep"} href={contentHref} routeCommitted={routeCommitted} />
          <ServerSidebarSlot key={`server-sidebar:${profile.currentUser.id}`}
            serverId={targetSidebar.kind === "server" ? targetSidebar.serverId : null} href={contentHref} routeCommitted={routeCommitted} />
          {breakpoint === "desktop" ? sidebar() : sidebar({ noHeader: false })}
        </div>
        {checkpoint.sidebar.kind === "server-skeleton"
          ? <ChannelSidebarSkeleton targetServerId={checkpoint.sidebar.serverId} />
          : checkpoint.sidebar.kind === "me-skeleton" ? <DmSidebarSkeleton /> : null}
      </>}
      main={(
        <div ref={mainMotionRef} data-slot="community-main-motion" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div hidden={Boolean(slotId)} className="flex min-h-0 min-w-0 flex-1 flex-col hidden:hidden">
            <DesktopChatPane key={profile.currentUser.id} active={!slotId} enablePane={breakpoint === "desktop"} guardSlotId={desktopSlotId(profile.currentUser.id, DESKTOP_HOME_ID)}>
              {!slotId ? (awaitingDesktopSlot ? <CommunityPendingFrame href={contentHref} /> : main) : null}
              {!slotId && <LazyTaskDetailSheet />}
            </DesktopChatPane>
          </div>
          {desktopTabs?.focusedSlots?.map(({ slotId: id, routeKey }) => (
            <div key={id} hidden={id !== slotId} className="flex min-h-0 min-w-0 flex-1 flex-col hidden:hidden">
              <DesktopDestination key={routeKey} routeKey={routeKey} slotId={id} active={id === slotId} enablePane={breakpoint === "desktop"}>
                {id === slotId ? main : null}
                {id === slotId && <LazyTaskDetailSheet />}
              </DesktopDestination>
            </div>
          ))}
        </div>
      )}
      userBarClearancePx={userBarClearancePx}
      userBar={(
        <UserBar
          breakpoint={breakpoint}
          user={user}
          onOpenProfile={onUserBarOpenProfile}
          onEditProfile={profile.openUserSettings}
          inboxBar={inboxBarElement}
          hasUnread={false}
          inboxOpen={inboxActive}
          inboxOpening={inboxOpening}
          onInboxOpenChange={onUserBarInboxOpenChange}
          onInboxPrefetch={inbox.onPrefetch}
          extension={userBarExtensionProp}
        />
      )}
      overlays={!isInitial && (
        <ShellFrameOverlays
          controller={profile}
          breakpoint={breakpoint}
          extraDialogs={extraDialogs}
          suppressProfileCard={profileInExtension}
          serverThemeScope={serverThemeScope}
        />
      )}
      />
    </>
  )
}

const EMPTY_RAIL_SERVERS: ReturnType<typeof useShellRailController>["railProps"]["servers"] = []

const ShellServerRail = memo(function ShellServerRail({
  railProps,
  breakpoint,
  bottomInset,
  footer,
}: {
  railProps: ReturnType<typeof useShellRailController>["railProps"]
  breakpoint: Breakpoint
  bottomInset?: number
  footer: React.ReactNode
}) {
  const hasServers = Array.isArray(railProps.servers)
  const liveHrefs = useCommunityRailHrefs(hasServers ? railProps.servers : EMPTY_RAIL_SERVERS, breakpoint, hasServers)
  return (
    <ServerRail
      {...railProps}
      homeHref={hasServers ? liveHrefs.homeHref : railProps.homeHref}
      threadsHref={hasServers ? liveHrefs.threadsHref : railProps.threadsHref}
      serverHrefs={hasServers ? liveHrefs.serverHrefs : railProps.serverHrefs}
      bottomInset={bottomInset}
      footer={footer}
    />
  )
})

function DesktopDestination({ routeKey, slotId, active, enablePane, children }: {
  routeKey: string
  slotId?: string
  active: boolean
  enablePane: boolean
  children: React.ReactNode
}) {
  const target = normalizeTabRouteKey(routeKey)?.entity
  const allowed = useCommunityWsStore(state => communityScopeAllowsAccess(state, {
    serverId: target?.type === "server-channel" ? target.serverId : null,
    channelId: target?.type === "dm" ? target.dmId
      : target?.type === "server-channel" || target?.type === "work-thread" ? target.channelId : undefined,
  }))
  if (!allowed) return children
  return <DesktopChatPane slotId={slotId} active={active} enablePane={enablePane}>{children}</DesktopChatPane>
}
