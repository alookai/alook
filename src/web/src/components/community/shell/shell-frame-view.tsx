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
import { useModalOverlayOpenEpoch } from "@/hooks/use-modal-overlay-state"
import { PopoverLayerProvider } from "@/lib/popover-layer"
import type { MobileEntryMotion } from "@/contexts/community/mobile-page-motion"
import { useSurfaceContinuityMotion } from "@/hooks/use-surface-continuity-motion"
import { ChannelSidebarSkeleton } from "@/components/community/channels/sidebar/channel-sidebar"
import { DmSidebarSkeleton } from "@/components/community/channels/dm/dm-sidebar-skeleton"
import { CommunityChunkErrorBoundary } from "./community-chunk-error-boundary"
import { CommunitySessionPendingFrame } from "./community-session-pending-frame"
import { CommunityPendingFrame } from "./community-pending-frame"
import { CommunityModuleRoute } from "./community-module-route"
import { resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import { ServerRail } from "./rail/server-rail"
import { useCommunityRailHrefs } from "./rail/use-community-rail-hrefs"
import { RailLowerMenu, RailStatusDock } from "./rail/rail-status-dock"
import { GentleRemindersRailAlert } from "./rail/gentle-reminders-rail-alert"
import { OfflineMachineRailAlert } from "./rail/offline-machine-rail-alert"
import { UserBar } from "./user-bar/user-bar"
import { MainComputerSetupBanner } from "./user-bar/main-computer-setup-banner"
import { LazyInboxPopover } from "./inbox/community-inbox-popover-lazy"
import { InboxDockTrigger } from "./inbox/inbox-dock-trigger"
import { ShellFrameOverlays } from "./shell-frame-overlays"
import { CommunityShellLayout } from "./community-shell-layout"
import { DmSidebarSlot } from "./dm-sidebar-slot"
import { BotTasksShellSubscription, FocusedTabSubscriptions } from "@/hooks/community/focused-tab-subscriptions"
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
import { useHomeRailAttentionProjection } from "@/lib/community-db/home-rail-projection"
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

const LazyDaemonUpdateRailAlert = createPreloadableLazy(
  () => import("./shell-overlays-bundle").then((m) => m.DaemonUpdateRailAlert),
  undefined,
  { silent: true },
).Component

function DaemonUpdateRailAlert(
  props: React.ComponentProps<typeof LazyDaemonUpdateRailAlert>,
) {
  return <LazyDaemonUpdateRailAlert {...props} />
}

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
  servers: readonly { id: string }[] | undefined,
): number {
  if (targetSidebar.kind === "server") {
    const index = servers?.findIndex((server) => server.id === targetSidebar.serverId) ?? -1
    return index >= 0 ? index + 1 : -1
  }
  return 0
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
  const modulePlan = useMemo(() => resolveCommunityModulePlan(contentHref), [contentHref])
  const targetSidebar = modulePlan.sidebar
  const sidebarMotionRef = useRef<HTMLDivElement>(null)
  const mainMotionRef = useRef<HTMLDivElement>(null)
  const sidebarSurfaceKey = targetSidebar.kind === "server"
    ? `server:${targetSidebar.serverId}`
    : "home"
  const sidebarRailOrderIndex = resolveSidebarRailOrderIndex(
    targetSidebar,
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
      onOpenPointerDown={inbox.onOpenPointerDown}
      onOpenChange={onUserBarInboxOpenChange}
    />
  ), [
    breakpoint,
    inbox.hasUnread,
    inbox.onOpenPointerDown,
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
  }), [profile.currentUser.avatar, profile.currentUser.id, profile.currentUser.name])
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
    || profile.forwardedPreview
    || profile.activePage
    || profile.editingProfile,
  )
  const modalOverlayEpoch = useModalOverlayOpenEpoch()
  const onRailDaemonUpdateOpenChange = useCallback((open: boolean) => {
    if (open) daemonUpdateHandlersRef.current.open()
    else daemonUpdateHandlersRef.current.collapse?.()
  }, [daemonUpdateHandlersRef])
  const daemonUpdateOpen = userBarExtension.active === "update" && !(breakpoint === "mobile" && surface === "detail")
  const [prevDaemonUpdateOpen, setPrevDaemonUpdateOpen] = useState(daemonUpdateOpen)
  const [prevModalOverlayEpoch, setPrevModalOverlayEpoch] = useState(modalOverlayEpoch)
  const [railDockCloseSignal, setRailDockCloseSignal] = useState(0)
  if (daemonUpdateOpen !== prevDaemonUpdateOpen) {
    setPrevDaemonUpdateOpen(daemonUpdateOpen)
    if (daemonUpdateOpen) setRailDockCloseSignal((n) => n + 1)
  }
  if (modalOverlayEpoch !== prevModalOverlayEpoch) {
    setPrevModalOverlayEpoch(modalOverlayEpoch)
    setRailDockCloseSignal((n) => n + 1)
  }
  const collapseDaemonUpdate = useCallback(
    () => onRailDaemonUpdateOpenChange(false),
    [onRailDaemonUpdateOpenChange],
  )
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
    return isMeDetail
      ? <MobilePage key="me-detail" parentPath="/c/me" desktopPassthrough>{content}</MobilePage>
      : content
  }, [children, checkpoint.targetHref, mainDmId, mainHref, mainKind, mainModule, profile.currentUser.id, routeCommitted, surface])
  const daemonUpdateMachines = daemonUpdate.update ? daemonUpdate.eligibleMachines : undefined
  const railFooter = useMemo(() => (
    <>
      <OfflineMachineRailAlert
        onOpenMachines={rail.onOpenMachines}
        onPopoverOpen={collapseDaemonUpdate}
      />
      {daemonUpdate.update ? (
        <DaemonUpdateRailAlert
          update={daemonUpdate.update}
          eligibleMachines={daemonUpdateMachines ?? []}
          open={daemonUpdateOpen}
          onOpenChange={onRailDaemonUpdateOpenChange}
          onRequestUpdate={onRequestDaemonUpdate}
        />
      ) : null}
      <GentleRemindersRailAlert
        onNavigate={rail.onOpenHref}
        onPopoverOpen={collapseDaemonUpdate}
      />
      <MainComputerSetupBanner />
      <RailStatusDock
        closeSignal={railDockCloseSignal}
        railVisible={breakpoint === "desktop" || surface === "list"}
        onPopoverOpen={collapseDaemonUpdate}
      />
    </>
  ), [
    breakpoint,
    collapseDaemonUpdate,
    daemonUpdate.update,
    daemonUpdateMachines,
    daemonUpdateOpen,
    onRailDaemonUpdateOpenChange,
    onRequestDaemonUpdate,
    rail.onOpenHref,
    rail.onOpenMachines,
    railDockCloseSignal,
    surface,
  ])
  const sidebarKind = checkpoint.sidebar.kind
  const sidebarSkeletonServerId = checkpoint.sidebar.kind === "server-skeleton"
    ? checkpoint.sidebar.serverId
    : null
  const targetSidebarServerId = targetSidebar.kind === "server" ? targetSidebar.serverId : null
  const railElement = useMemo(() => (
    <PopoverLayerProvider value="shell">
      <ShellServerRail
        railProps={rail.railProps}
        breakpoint={breakpoint}
        bottomInset={userBarClearancePx}
        footer={railFooter}
      />
    </PopoverLayerProvider>
  ), [breakpoint, rail.railProps, railFooter, userBarClearancePx])
  const sidebarElement = useMemo(() => (focused ? null : (
    <>
      <div
        ref={sidebarMotionRef}
        hidden={sidebarKind !== "keep"}
        inert={sidebarKind !== "keep"}
        aria-hidden={sidebarKind !== "keep" || undefined}
        className="flex min-h-0 flex-1 flex-col"
      >
        <DmSidebarSlot
          key={`dm-sidebar:${profile.currentUser.id}`}
          visible={sidebarKind === "keep"}
          href={contentHref}
          routeCommitted={routeCommitted}
        />
        <ServerSidebarSlot key={`server-sidebar:${profile.currentUser.id}`}
          serverId={targetSidebarServerId} href={contentHref} routeCommitted={routeCommitted} />
        {breakpoint === "desktop" ? sidebar() : sidebar({ noHeader: false })}
      </div>
      {sidebarKind === "server-skeleton" && sidebarSkeletonServerId !== null
        ? <ChannelSidebarSkeleton targetServerId={sidebarSkeletonServerId} />
        : sidebarKind === "me-skeleton" ? <DmSidebarSkeleton /> : null}
    </>
  )), [
    breakpoint,
    contentHref,
    focused,
    profile.currentUser.id,
    routeCommitted,
    sidebar,
    sidebarKind,
    sidebarSkeletonServerId,
    targetSidebarServerId,
  ])
  const focusedSlots = desktopTabs?.focusedSlots
  const mainElement = useMemo(() => (
    <div ref={mainMotionRef} data-slot="community-main-motion" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div hidden={Boolean(slotId)} className="flex min-h-0 min-w-0 flex-1 flex-col hidden:hidden">
        <DesktopChatPane
          key={profile.currentUser.id}
          active={!slotId}
          enablePane={breakpoint === "desktop"}
          guardSlotId={desktopSlotId(profile.currentUser.id, DESKTOP_HOME_ID)}
        >
          {!slotId ? (awaitingDesktopSlot ? <CommunityPendingFrame href={contentHref} /> : main) : null}
          {!slotId && <LazyTaskDetailSheet />}
        </DesktopChatPane>
      </div>
      {focusedSlots?.map(({ slotId: id, routeKey }) => (
        <div key={id} hidden={id !== slotId} className="flex min-h-0 min-w-0 flex-1 flex-col hidden:hidden">
          <DesktopDestination
            key={routeKey}
            routeKey={routeKey}
            slotId={id}
            active={id === slotId}
            enablePane={breakpoint === "desktop"}
          >
            {id === slotId ? main : null}
            {id === slotId && <LazyTaskDetailSheet />}
          </DesktopDestination>
        </div>
      ))}
    </div>
  ), [awaitingDesktopSlot, breakpoint, contentHref, focusedSlots, main, profile.currentUser.id, slotId])
  const overlaysElement = useMemo(() => (!isInitial && (
    <ShellFrameOverlays
      controller={profile}
      breakpoint={breakpoint}
      extraDialogs={extraDialogs}
      suppressProfileCard={profileInExtension}
      serverThemeScope={serverThemeScope}
    />
  )), [breakpoint, extraDialogs, isInitial, profile, profileInExtension, serverThemeScope])
  if (modulePlan.route === "community-root-redirect") {
    return <CommunitySessionPendingFrame pathname={contentHref}>{main}</CommunitySessionPendingFrame>
  }
  return (
    <>
      <BotTasksShellSubscription />
      {focused && (
        <FocusedTabSubscriptions
          key={profile.currentUser.id}
          serverId={activeServerId}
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
      rail={railElement}
      preserveHiddenMobileModules
      sidebar={sidebarElement}
      main={mainElement}
      userBarClearancePx={userBarClearancePx}
      userBar={(
        <ShellUserBar
          breakpoint={breakpoint}
          user={user}
          onOpenProfile={onUserBarOpenProfile}
          onEditProfile={profile.openUserSettings}
          inboxBar={inboxBarElement}
          inboxOpen={inboxActive}
          inboxOpening={inboxOpening}
          onInboxOpenChange={onUserBarInboxOpenChange}
          onInboxPrefetch={inbox.onPrefetch}
          extension={userBarExtensionProp}
        />
      )}
      overlays={overlaysElement}
      />
    </>
  )
}

const EMPTY_RAIL_SERVERS: ReturnType<typeof useShellRailController>["railProps"]["servers"] = []
const wrapRailLowerSection = (content: React.ReactNode) => <RailLowerMenu>{content}</RailLowerMenu>

const ShellUserBar = memo(function ShellUserBar({
  user,
  inboxBar,
  ...props
}: Omit<React.ComponentProps<typeof UserBar>, "hasUnread" | "user"> & {
  user: { id: string; name: string; avatar: string }
}) {
  const { runningBots } = useRunningOwnedBots()
  const userWithBots = useMemo(
    () => ({ ...user, runningBotCount: runningBots.length }),
    [runningBots.length, user],
  )
  return <UserBar {...props} user={userWithBots} inboxBar={inboxBar} hasUnread={false} />
})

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
  const communityDb = useOptionalCommunityDbRegistry()
  const hasServers = Array.isArray(railProps.servers)
  const useLiveHomeAttention = hasServers && Boolean(communityDb)
  const liveHrefs = useCommunityRailHrefs(hasServers ? railProps.servers : EMPTY_RAIL_SERVERS, breakpoint, hasServers)
  const liveHomeAttention = useHomeRailAttentionProjection(useLiveHomeAttention)
  return (
    <ServerRail
      {...railProps}
      homeHref={hasServers ? liveHrefs.homeHref : railProps.homeHref}
      serverHrefs={hasServers ? liveHrefs.serverHrefs : railProps.serverHrefs}
      homeUnread={useLiveHomeAttention ? liveHomeAttention.unread : railProps.homeUnread}
      homeUnreadCount={useLiveHomeAttention ? liveHomeAttention.count : railProps.homeUnreadCount}
      bottomInset={bottomInset}
      footer={footer}
      renderLowerSection={wrapRailLowerSection}
    />
  )
})

const DesktopDestination = memo(function DesktopDestination({ routeKey, slotId, active, enablePane, children }: {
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
      : target?.type === "server-channel" ? target.channelId : undefined,
  }))
  if (!allowed) return children
  return <DesktopChatPane slotId={slotId} active={active} enablePane={enablePane}>{children}</DesktopChatPane>
})
