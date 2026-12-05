"use client"

import { MobilePage } from "./mobile-page"
import { useCallback, useMemo, useRef, type RefObject } from "react"
import type { MobileEntryMotion } from "@/contexts/community/mobile-page-motion"
import { useSurfaceContinuityMotion } from "@/hooks/use-surface-continuity-motion"
import { DmRoute } from "@/components/community/channels/dm-route"
import { ChannelSidebarSkeleton } from "@/components/community/channels/channel-sidebar"
import { DmSidebarSkeleton } from "@/components/community/channels/dm-sidebar"
import { CommunitySessionPendingFrame } from "./community-session-pending-frame"
import { CommunityPendingFrame } from "./community-pending-frame"
import { CommunityModuleRoute } from "./community-module-route"
import { communityServerId, resolveCommunityModulePlan } from "@/lib/community/community-route"
import { ServerRail } from "./server-rail"
import { UserBar } from "./user-bar"
import { InboxPopover } from "./community-inbox-popover"
import { ShellFrameOverlays } from "./shell-frame-overlays"
import { CommunityShellLayout } from "./community-shell-layout"
import { DmSidebarSlot } from "./dm-sidebar-slot"
import { ServerSidebarSlot } from "./server-sidebar-slot"
import { ProfileCard } from "../social/profile-card"
import type { Breakpoint } from "@/hooks/use-mobile"
import type { CommunityCheckpointPlan } from "@/lib/community/community-route"
import type { ShellFrameProps } from "./shell-frame-types"
import type { useShellRailController } from "./use-shell-rail-controller"
import type { useShellProfileController } from "./use-shell-profile-controller"
import type { useShellInboxController } from "./use-shell-inbox-controller"
import type { useShellDaemonUpdateController } from "./use-shell-daemon-update-controller"
import type { UserBarExtensionState } from "./user-bar-extension-state"
import { userBarUpdateBadgePhase } from "./user-bar-extension-state"
import type { OpenProfile } from "../social/profile-types"
import { useRunningOwnedBots } from "@/hooks/community/use-running-owned-bots"
import { ProfileRunningBotsCard } from "@/components/community/social/profile-running-bots-card"

type Props = Pick<ShellFrameProps, "sidebar" | "children" | "extraDialogs"> & {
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
  const contentHref = checkpoint.main.kind === "keep" ? checkpoint.targetHref : checkpoint.main.href
  const modulePlan = resolveCommunityModulePlan(contentHref)
  const targetSidebar = modulePlan.sidebar
  const sidebarMotionRef = useRef<HTMLDivElement>(null)
  const mainMotionRef = useRef<HTMLDivElement>(null)
  const sidebarSurfaceKey = targetSidebar.kind === "server"
    ? `server:${targetSidebar.serverId}`
    : "home"
  const sidebarRailOrderIndex = targetSidebar.kind === "server"
    ? (rail.railProps.servers?.findIndex((server) => server.id === targetSidebar.serverId) ?? -1)
    : -1
  const mainKind = checkpoint.main.kind
  const mainHref = checkpoint.main.kind === "keep" ? "" : checkpoint.main.href
  const mainDmId = checkpoint.main.kind === "dm-route" ? checkpoint.main.dmId : ""
  const mainModule = checkpoint.main.kind === "module-route" ? checkpoint.main.module : null
  const mainSurfaceKey = checkpoint.targetHref.split("?")[0] ?? checkpoint.targetHref
  useSurfaceContinuityMotion({
    ref: sidebarMotionRef,
    surfaceKey: sidebarSurfaceKey,
    orderIndex: sidebarRailOrderIndex,
    offsetPx: 6,
    durationMs: 180,
    startOpacity: 0.78,
    enabled: breakpoint !== "unknown" && checkpoint.sidebar.kind === "keep",
  })
  useSurfaceContinuityMotion({
    ref: mainMotionRef,
    surfaceKey: mainSurfaceKey,
    offsetPx: 4,
    durationMs: 160,
    startOpacity: 0.84,
    enabled: breakpoint === "desktop" && mainKind !== "target-skeleton",
  })
  const { runningBots } = useRunningOwnedBots()
  const inboxActive = userBarExtension.active === "inbox"
  const inboxElement = useMemo(() => (
    inboxActive ? <InboxPopover {...inbox.popoverProps} surface="extension" /> : null
  ), [inboxActive, inbox.popoverProps])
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
      <ProfileCard
        data={profile.profile.data}
        x={profile.profile.x}
        y={profile.profile.y}
        bp={breakpoint}
        onClose={profile.closeProfile}
        onMessage={profile.profileMessage}
        isSelf
        runningBots={runningBots}
        onUpdateStatus={profile.updateOwnStatus}
        onOpenOwnerProfile={profile.openOwnerProfile}
        onOpenBotAudit={profile.openBotAudit}
        extension
      />
    ) : null
  ), [
    breakpoint,
    profile.closeProfile,
    profile.openBotAudit,
    profile.openOwnerProfile,
    profile.profile,
    profile.profileMessage,
    profile.updateOwnStatus,
    profileInExtension,
    runningBots,
  ])
  const profileCompanionElement = useMemo(() => (
    profileInExtension && runningBots.length > 0 ? (
      <ProfileRunningBotsCard
        runningBots={runningBots}
        onOpenBotAudit={profile.openBotAudit}
        showShadow={breakpoint !== "mobile"}
      />
    ) : null
  ), [breakpoint, profile.openBotAudit, profileInExtension, runningBots])
  const daemonUpdateRequest = daemonUpdate.request
  const onRequestDaemonUpdate = useCallback(() => { void daemonUpdateRequest() }, [daemonUpdateRequest])
  const dismissSuspended = Boolean(
    profile.preview
    || profile.attachmentPreview
    || profile.activePage
    || profile.editingProfile,
  )
  const userBarExtensionProp = useMemo(() => ({
    active: userBarExtension.active,
    inbox: inboxElement,
    profile: profileElement,
    profileCompanion: profileCompanionElement,
    update: daemonUpdate.update,
    updateBadgePhase: userBarUpdateBadgePhase(userBarExtension),
    eligibleMachines: daemonUpdate.eligibleMachines,
    onOpenUpdate: onUserBarOpenUpdate,
    onRequestUpdate: onRequestDaemonUpdate,
    onDismiss: dismissUserBarExtension,
    dismissSuspended,
  }), [
    daemonUpdate.eligibleMachines,
    daemonUpdate.update,
    dismissSuspended,
    dismissUserBarExtension,
    inboxElement,
    onRequestDaemonUpdate,
    onUserBarOpenUpdate,
    profileCompanionElement,
    profileElement,
    userBarExtension,
  ])

  const main = useMemo(() => {
    const content = mainKind === "dm-route" ? (
      <DmRoute key={`${profile.currentUser.id}/${mainDmId}`} dmId={mainDmId}
        routeCommitted={routeCommitted} />
    ) : mainKind === "server-route" || (mainKind === "module-route" && mainModule) ? (
      <CommunityModuleRoute key={`${profile.currentUser.id}/${mainKind === "server-route"
        ? `server:${communityServerId(mainHref)}`
        : mainModule}`} href={mainHref} routeCommitted={routeCommitted} />
    ) : mainKind === "keep" ? children : (
      <CommunityPendingFrame href={checkpoint.targetHref} reserveBackSlot={surface === "detail"} />
    )
    const isMeDetail = surface === "detail" && checkpoint.targetHref.startsWith("/c/me/")
    return isMeDetail
      ? <MobilePage key={checkpoint.targetHref.split("?")[0]} parentPath="/c/me">{content}</MobilePage>
      : content
  }, [children, checkpoint.targetHref, mainDmId, mainHref, mainKind, mainModule, profile.currentUser.id, routeCommitted, surface])
  if (modulePlan.route === "community-root-redirect") {
    return <CommunitySessionPendingFrame pathname={contentHref}>{main}</CommunitySessionPendingFrame>
  }
  return (
    <CommunityShellLayout
      breakpoint={breakpoint}
      surface={surface}
      motionKey={checkpoint.targetHref}
      mobileMotionRef={mobileMotionRef}
      rail={<ServerRail {...rail.railProps} bottomInset={60} />}
      preserveHiddenMobileModules
      sidebar={<>
        <div
          ref={sidebarMotionRef}
          hidden={checkpoint.sidebar.kind !== "keep"}
          inert={checkpoint.sidebar.kind !== "keep"}
          aria-hidden={checkpoint.sidebar.kind !== "keep" || undefined}
          className="flex min-h-0 flex-1 flex-col"
        >
          <DmSidebarSlot visible={checkpoint.sidebar.kind === "keep"} href={contentHref} routeCommitted={routeCommitted} />
          {targetSidebar.kind === "server" && <ServerSidebarSlot key={`${profile.currentUser.id}/${targetSidebar.serverId}`}
            serverId={targetSidebar.serverId} href={contentHref} routeCommitted={routeCommitted} />}
          {breakpoint === "desktop" ? sidebar() : sidebar({ noHeader: false })}
        </div>
        {checkpoint.sidebar.kind === "server-skeleton"
          ? <ChannelSidebarSkeleton targetServerId={checkpoint.sidebar.serverId} />
          : checkpoint.sidebar.kind === "me-skeleton" ? <DmSidebarSkeleton /> : null}
      </>}
      main={(
        <div ref={mainMotionRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {main}
        </div>
      )}
      userBar={(
        <UserBar
          breakpoint={breakpoint}
          user={user}
          onOpenProfile={onUserBarOpenProfile}
          onEditProfile={profile.openUserSettings}
          inbox={inboxElement ?? true}
          hasUnread={inbox.hasUnread}
          unreadCount={inbox.unreadCount}
          unreadCountPartial={inbox.unreadCountPartial}
          inboxOpen={inboxActive}
          inboxOpening={inboxOpening}
          onInboxOpenChange={onUserBarInboxOpenChange}
          extension={userBarExtensionProp}
        />
      )}
      overlays={!isInitial && (
        <ShellFrameOverlays
          controller={profile}
          breakpoint={breakpoint}
          extraDialogs={extraDialogs}
          suppressProfileCard={profileInExtension}
        />
      )}
    />
  )
}
