"use client"

import { requestNativeBack } from "@/components/ui/native-back-layer"
import type { MobileEntryMotion } from "@/contexts/community/mobile-page-motion"
import { MobilePageBackContext, type MobilePageBack } from "@/contexts/community/mobile-page-back"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { getCommunityRuntime } from "@/stores/community/runtime"
import type { UserSettingsInitialTab } from "@/stores/community/ui-store"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { discoverDocumentUpdate } from "@/lib/business-schema-lifecycle"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { isDesktop, isTauri } from "@alook/shared/mode"
import {
  DesktopSlotContext,
  DesktopTabsActionsContext,
  desktopSlotId,
  useDesktopHistoryTabId,
  type DesktopTabNavigationBridge,
} from "@/contexts/community/desktop-tabs"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { getThemeScopeDomProps } from "@/lib/theme/pack-contract"
import { ThemeScopeProvider, useShellThemeScope } from "@/lib/theme/theme-scope"
import { cn } from "@/lib/utils"
import { useQueryClient } from "@tanstack/react-query"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useLatestRef } from "@/hooks/use-latest-ref"

import {
  advanceCommunityCommittedFrame,
  channelHref,
  dmHref,
  isPublishedNonStructuralCommit,
  normalizeCommunityHref,
  resolveCommunityCheckpointPlan,
  resolveCommunityModulePlan,
  resolveCommunityRoute,
  type CommunityCommittedFrame,
} from "@/lib/community/navigation/community-route"
import { resolveMobileThreadBackTarget } from "@/lib/community/navigation/mobile-return-stack"
import { communityKeys } from "@/lib/query-keys"

import { useCommunityWsStore } from "@/stores/community/ws"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useNativeSystemNotifications } from "@/hooks/community/use-native-system-notifications"
import { useAppActionUrlConsumer } from "@/hooks/community/use-app-action-url-consumer"
import { useNativeUnreadBadge } from "@/hooks/community/use-native-unread-badge"
import { CommunityRouteContext, type NativeNotificationConversationConsumer } from "./community-route-context"
import { preloadMediaOverlays } from "./media-overlays-lazy"
import { ShellFrameView } from "./shell-frame-view"
import { useShellRailController } from "./rail/use-shell-rail-controller"
import { useShellProfileController } from "./user-bar/use-shell-profile-controller"
import { useShellInboxController } from "./inbox/use-shell-inbox-controller"
import { hasPendingParentReturn, useCommunityNavigationController } from "./use-community-navigation-controller"
import type { ShellFrameProps } from "./shell-frame-types"
import {
  initialUserBarExtensionState,
  userBarExtensionReducer,
} from "./user-bar/user-bar-extension-state"
import { useShellDaemonUpdateController } from "./user-bar/use-shell-daemon-update-controller"
import { flushOwnerServerDeleteRouteCommit } from "@/lib/community/ws/scope-eviction"
import {
  observeOwnerServerDeleteRouteCommit,
  registerOwnerServerDeleteRoute,
} from "@/lib/community/channels/eject-server"
import { useNativeMobileBack } from "@/hooks/community/use-native-mobile-back"
import { useInboxShortcut } from "@/hooks/community/use-inbox-shortcut"
import {
  useRouteChannelProjection,
  useServerTreeProjection,
} from "@/lib/community-db/projections"

const LazyDesktopTabsHost = createPreloadableLazy(
  () => import("./desktop-tabs/desktop-tabs-bundle").then(mod => mod.DesktopTabsHost),
  undefined, { silent: true },
).Component

export function ShellFrame(props: ShellFrameProps) {
  const {
    view,
    activeServerId,
    frameHref,
    sidebar,
    children,
    extraDialogs,
    onOpenActiveServerSettings,
    onOpenActiveServerInvite,
    onOpenActiveServerNotifications,
    ownerDeleteRouteScope,
  } = props
  const notificationConsumer = useRef<NativeNotificationConversationConsumer | null>(null)
  const queryClient = useQueryClient()
  const currentUser = useCurrentUser()
  const desktopNative = isTauri() && isDesktop()
  const frameTabId = useDesktopHistoryTabId(desktopNative ? currentUser.id : null)
  const [registeredBridge, setDesktopTabBridge] = useState<DesktopTabNavigationBridge | null>()
  const desktopTabBridge = desktopNative && registeredBridge?.accountId === currentUser.id ? registeredBridge : null
  const slotId = frameTabId && desktopTabBridge?.ownsTab?.(frameTabId, frameHref)
    ? desktopSlotId(currentUser.id, frameTabId) : null
  const accessEpoch = useCommunityWsStore((state) => state.accessEpoch)
  const breakpoint = useBreakpoint()
  const [committedFrameState, setCommittedFrameState] = useState<CommunityCommittedFrame>(() => ({
    ...normalizeCommunityHref(frameHref),
    revision: 0,
  }))
  const committedFrame = advanceCommunityCommittedFrame(committedFrameState, frameHref)
  if (committedFrame !== committedFrameState) {
    setCommittedFrameState(committedFrame)
  }
  useLayoutEffect(() => {
    if (ownerDeleteRouteScope) {
      registerOwnerServerDeleteRoute(queryClient,
        ownerDeleteRouteScope.serverId,
        ownerDeleteRouteScope.token,
      )
    }
    observeOwnerServerDeleteRouteCommit(queryClient, frameHref)
  }, [frameHref, ownerDeleteRouteScope, queryClient])
  useEffect(() => {
    flushOwnerServerDeleteRouteCommit(queryClient)
  }, [frameHref, queryClient])
  const navigation = useCommunityNavigationController(committedFrame)
  const replacePath = navigation.replace
  const route = resolveCommunityRoute(committedFrame.pathname)
  const committedModule = resolveCommunityModulePlan(committedFrame.pathname)
  const committedChannelId = committedModule.main.kind === "server-conversation"
    ? committedModule.main.leafId
    : committedModule.main.kind === "dm"
      ? committedModule.main.dmId
      : null
  const committedChannel = useRouteChannelProjection(committedChannelId)
  const target = navigation.pendingHref
    ? normalizeCommunityHref(navigation.pendingHref)
    : null
  const targetServerId = target?.scope.kind === "server" ? target.scope.serverId : null
  const targetModulePlan = navigation.pendingHref
    ? resolveCommunityModulePlan(navigation.pendingHref)
    : null
  const targetChannelId = targetModulePlan?.main.kind === "server-conversation"
    ? targetModulePlan.main.leafId
    : targetModulePlan?.main.kind === "dm"
      ? targetModulePlan.main.dmId
      : null
  const targetServer = useServerTreeProjection(targetServerId)
  const targetRouteChannel = useRouteChannelProjection(targetChannelId)
  const displayedModule = targetModulePlan ?? committedModule
  const displayedChannelId = targetModulePlan ? targetChannelId : committedChannelId
  const displayedChannel = targetModulePlan ? targetRouteChannel : committedChannel
  const displayedRoute = target ? resolveCommunityRoute(target.href) : route
  const isDisplayedServerThread = displayedModule.sidebar.kind === "server"
    && displayedChannel?.id === displayedChannelId
    && displayedChannel.serverId === displayedModule.sidebar.serverId
    && Boolean(displayedChannel.parentChannelId)
  const isDisplayedDmThread = displayedModule.sidebar.kind === "me"
    && displayedModule.main.kind === "dm"
    && displayedChannel?.id === displayedChannelId
    && displayedChannel.serverId === null
    && Boolean(displayedChannel.parentChannelId)
  const structuralMobileParentPath = isDisplayedServerThread
    && displayedModule.sidebar.kind === "server" && displayedChannel?.parentChannelId
    ? channelHref(displayedModule.sidebar.serverId, displayedChannel.parentChannelId)
    : isDisplayedDmThread && displayedChannel?.parentChannelId
      ? dmHref(displayedChannel.parentChannelId)
      : displayedRoute.parentPath
  const mobileParentPath = (isDisplayedServerThread || isDisplayedDmThread) && structuralMobileParentPath
    ? resolveMobileThreadBackTarget({
        returnHref: navigation.mobileReturnHref,
        fallbackParentPath: structuralMobileParentPath,
        currentHref: target?.href ?? committedFrame.href,
      })
    : structuralMobileParentPath
  const targetReady = targetServerId
    ? queryClient.getQueryData(communityKeys.server(targetServerId)) !== undefined
      || targetServer !== undefined
    : target?.scope.kind === "me"
      ? queryClient.getQueryData(communityKeys.dms()) !== undefined
      : false
  const checkpoint = resolveCommunityCheckpointPlan({
    committedFrame,
    targetHref: navigation.pendingHref ?? (normalizeCommunityHref(navigation.publishedHref).leafKey !== committedFrame.leafKey
      ? navigation.entryIntent?.href ?? navigation.publishedHref : navigation.publishedHref),
    pending: navigation.navigationPending,
    targetReady,
  })
  const projectedView = checkpoint.rail.kind === "target"
    ? checkpoint.rail.view
    : view
  const projectedActiveServerId = checkpoint.rail.kind === "target"
    ? checkpoint.rail.activeServerId
    : activeServerId

  const rail = useShellRailController({
    navigation,
    queryClient,
    breakpoint,
    view,
    activeServerId,
    projectedView,
    projectedActiveServerId,
    onOpenActiveServerSettings,
    onOpenActiveServerInvite,
    onOpenActiveServerNotifications,
    accountId: currentUser.id,
    subscribeRailHrefs: false,
    subscribeHomeAttention: false,
  })
  const profile = useShellProfileController({
    router: navigation,
    queryClient,
    cancelPendingNavigation: navigation.cancelPendingNavigation,
    view,
    activeServerId,
  })
  const [userBarExtension, setUserBarExtension] = useAtom(useCreateAtom(initialUserBarExtensionState))
  const userBarExtensionActiveRef = useLatestRef(userBarExtension.active)
  const dispatchUserBarExtension = useCallback((action: Parameters<typeof userBarExtensionReducer>[1]) => {
    setUserBarExtension((state) => userBarExtensionReducer(state, action))
  }, [setUserBarExtension])
  const closeInboxExtension = useCallback(() => {
    dispatchUserBarExtension({ type: "extension.close", extension: "inbox" })
  }, [dispatchUserBarExtension])
  const dismissNativeConversation = useNativeSystemNotifications(currentUser.id, committedFrame, navigation, notificationConsumer)
  useAppActionUrlConsumer(navigation.publishedHref, breakpoint, navigation)
  useNativeUnreadBadge(currentUser.id)
  const inbox = useShellInboxController({
    router: navigation,
    queryClient,
    cancelPendingNavigation: navigation.cancelPendingNavigation,
    publishedHref: navigation.publishedHref,
    navigationPending: navigation.navigationPending,
    pendingHref: navigation.pendingHref,
    viewerId: currentUser.id,
    dismissNativeConversation,
    onCloseExtension: closeInboxExtension,
    deferJumpNavigation: breakpoint !== "mobile",
    openSurface: breakpoint === "mobile" ? "mobile" : "desktop",
    onPreviewImage: profile.previewImage,
    onPreviewAttachment: profile.previewAttachment,
    onOpenPage: profile.openPage,
  })
  const daemonUpdate = useShellDaemonUpdateController({
    userId: currentUser.id,
    extensionState: userBarExtension,
    dispatch: dispatchUserBarExtension,
  })
  const inboxOnOpenChange = inbox.onOpenChange
  const closeProfile = profile.closeProfile
  const closePreview = profile.closePreview
  const onAttachmentPreviewOpenChange = profile.onAttachmentPreviewOpenChange
  const onForwardedPreviewOpenChange = profile.onForwardedPreviewOpenChange
  const onActivePageOpenChange = profile.onActivePageOpenChange
  const openProfile = profile.openProfile
  const collapseDaemonUpdate = daemonUpdate.collapse
  const openDaemonUpdate = daemonUpdate.open
  const applyInboxOpenChange = useCallback((open: boolean) => {
    if (!open) {
      inboxOnOpenChange(false)
      dispatchUserBarExtension({ type: "extension.close", extension: "inbox" })
      return
    }
    const active = userBarExtensionActiveRef.current
    if (active === "profile") closeProfile()
    if (active === "update") collapseDaemonUpdate()
    inboxOnOpenChange(true)
    dispatchUserBarExtension({ type: "extension.open", extension: "inbox" })
  }, [closeProfile, collapseDaemonUpdate, dispatchUserBarExtension, inboxOnOpenChange, userBarExtensionActiveRef])
  const [inboxOpenRequest, setInboxOpenRequest] = useAtom(useCreateAtom<{
    viewerId: string
    href: string
    currentFrameOnly?: boolean
    isCurrent: () => boolean
  } | null>(null))
  const inboxOpenRequestRef = useLatestRef(inboxOpenRequest)
  const requestInboxOpen = useCallback((fromUserBar: boolean) => {
    setInboxOpenRequest(null)
    const published = normalizeCommunityHref(navigation.publishedHref)
    const currentFrameOnly = navigation.pendingHref === null && published.leafKey !== committedFrame.leafKey
    const target = normalizeCommunityHref(navigation.pendingHref
      ?? (currentFrameOnly ? committedFrame.href : navigation.publishedHref))
    const eligible = breakpoint !== "mobile" || resolveCommunityModulePlan(target.href).surface === "list"
    const externalDetail = !fromUserBar && breakpoint === "mobile"
      && (committedFrame.surface === "detail" || checkpoint.surface === "detail")
    if (eligible && !externalDetail) {
      if (navigation.pendingHref !== null
        || !isPublishedNonStructuralCommit(committedFrame, navigation.publishedHref, target.href)) {
        setInboxOpenRequest({
          viewerId: currentUser.id,
          href: target.href,
          currentFrameOnly,
          isCurrent: navigation.pendingHref !== null
            ? navigation.captureIntent({ pendingCommitHref: target.href })
            : navigation.captureIntent(),
        })
        return
      }
      applyInboxOpenChange(true)
      return
    }
    const request = {
      viewerId: currentUser.id,
      href: "/c/me",
      isCurrent: navigation.captureIntent({ nextCommitHref: "/c/me" }),
    }
    navigation.push("/c/me")
    setInboxOpenRequest(request)
  }, [applyInboxOpenChange, breakpoint, checkpoint.surface, committedFrame, currentUser.id, navigation, setInboxOpenRequest])
  const openInbox = useCallback(() => requestInboxOpen(false), [requestInboxOpen])
  const onUserBarInboxOpenChange = useCallback((open: boolean) => {
    if (open) {
      requestInboxOpen(true)
      return
    }
    setInboxOpenRequest(null)
    applyInboxOpenChange(false)
  }, [applyInboxOpenChange, requestInboxOpen, setInboxOpenRequest])
  const onToggleInboxShortcut = useCallback(() => {
    if (slotId) {
      desktopTabBridge?.selectHome?.()
      applyInboxOpenChange(true)
      return
    }
    onUserBarInboxOpenChange(!(userBarExtensionActiveRef.current === "inbox" || inboxOpenRequestRef.current !== null))
  }, [
    applyInboxOpenChange,
    desktopTabBridge,
    inboxOpenRequestRef,
    onUserBarInboxOpenChange,
    slotId,
    userBarExtensionActiveRef,
  ])
  useInboxShortcut(true, onToggleInboxShortcut)
  useEffect(() => {
    if (!inboxOpenRequest) return
    if (inboxOpenRequest.viewerId !== currentUser.id || !inboxOpenRequest.isCurrent()) {
      setInboxOpenRequest(null)
      return
    }
    const published = normalizeCommunityHref(navigation.publishedHref)
    const target = normalizeCommunityHref(inboxOpenRequest.href)
    const publicationMatches = inboxOpenRequest.currentFrameOnly
      ? committedFrame.leafKey === target.leafKey && published.leafKey === target.leafKey
      : isPublishedNonStructuralCommit(committedFrame, navigation.publishedHref, target.href)
    if (navigation.navigationPending || navigation.pendingHref !== null
      || !publicationMatches
      || (breakpoint === "mobile" && checkpoint.surface !== "list")) return
    setInboxOpenRequest(null)
    applyInboxOpenChange(true)
  }, [applyInboxOpenChange, breakpoint, checkpoint.surface, committedFrame, currentUser.id, inboxOpenRequest,
    navigation.navigationPending, navigation.pendingHref, navigation.publishedHref, setInboxOpenRequest])
  const dismissUserBarExtension = useCallback(() => {
    setInboxOpenRequest(null)
    const active = userBarExtensionActiveRef.current
    if (active === "inbox") inboxOnOpenChange(false)
    if (active === "profile") closeProfile()
    if (active === "update") collapseDaemonUpdate()
    dispatchUserBarExtension({
      type: "extension.close",
      extension: active,
    })
  }, [
    closeProfile,
    collapseDaemonUpdate,
    dispatchUserBarExtension,
    inboxOnOpenChange,
    setInboxOpenRequest,
    userBarExtensionActiveRef,
  ])
  const onUserBarOpenProfile = useCallback<ReturnType<typeof useShellProfileController>["openProfile"]>((
    name,
    event,
    discriminator,
    targetUserId,
    scopeServerId,
  ) => {
    if (inboxOpenRequestRef.current !== null || userBarExtensionActiveRef.current !== "none") {
      dismissUserBarExtension()
      return
    }
    openProfile(name, event, discriminator, targetUserId, scopeServerId)
    dispatchUserBarExtension({ type: "extension.open", extension: "profile" })
  }, [dismissUserBarExtension, dispatchUserBarExtension, inboxOpenRequestRef, openProfile, userBarExtensionActiveRef])
  const onUserBarOpenUpdate = useCallback(() => {
    setInboxOpenRequest(null)
    const active = userBarExtensionActiveRef.current
    if (active === "inbox") inboxOnOpenChange(false)
    if (active === "profile") closeProfile()
    openDaemonUpdate()
  }, [closeProfile, inboxOnOpenChange, openDaemonUpdate, setInboxOpenRequest, userBarExtensionActiveRef])
  useEffect(() => {
    if (breakpoint !== "mobile" || checkpoint.surface !== "detail" || userBarExtension.active === "none") return
    dismissUserBarExtension()
  }, [breakpoint, checkpoint.surface, dismissUserBarExtension, userBarExtension.active])
  const mobileMotionRef = useRef<MobileEntryMotion | null>(null)
  const parentReturnPending = hasPendingParentReturn(navigation)
  const mobileBackTarget = navigation.navigationPending && !parentReturnPending
    ? committedFrame.href : mobileParentPath
  const dismissNativeBackShellOverlay = useCallback(() => {
    if (navigation.navigationPending && !parentReturnPending
      && !(breakpoint === "mobile" && checkpoint.surface === "detail" && mobileMotionRef.current)) {
      replacePath(committedFrame.href)
      return true
    }
    if (breakpoint === "mobile" && checkpoint.surface === "detail") return false
    if (userBarExtensionActiveRef.current === "none") return false
    dismissUserBarExtension()
    return true
  }, [
    breakpoint,
    checkpoint.surface,
    committedFrame.href,
    dismissUserBarExtension,
    navigation.navigationPending,
    parentReturnPending,
    replacePath,
    userBarExtensionActiveRef,
  ])
  const pageBack = useRef<MobilePageBack | null>(null)
  const pageBackRegistry = useMemo(() => ({ register: (request: MobilePageBack) => {
    pageBack.current = request
    return () => { if (pageBack.current === request) pageBack.current = null }
  } }), [])
  const goBackMobile = useCallback((target = mobileBackTarget) => {
    if (!target) return
    if (breakpoint === "mobile") {
      if (requestNativeBack(document) !== "none" || dismissNativeBackShellOverlay()) return
      if (parentReturnPending && navigation.pendingHref
        && normalizeCommunityHref(target).href === normalizeCommunityHref(navigation.pendingHref).href) return
      const cancellingEntry = navigation.navigationPending && !parentReturnPending
      if (!cancellingEntry && pageBack.current?.(target)) return
      const returnTarget = cancellingEntry ? committedFrame.href : target
      const motion = mobileMotionRef.current
      if (motion) {
        if (motion.isExiting()) return
        const runtime = getCommunityRuntime(queryClient)
        const current = navigation.captureIntent(navigation.pendingHref
          ? { pendingCommitHref: navigation.pendingHref } : undefined)
        void motion.exitEntry().then((finished) => {
          if (finished && runtime.lifecycle.get().active && runtime.ws.get().accessEpoch === accessEpoch
            && window.matchMedia("(max-width: 639px)").matches && current()) navigation.replace(returnTarget, { resume: true })
          else if (finished) motion.resetExit()
        })
        return
      }
      navigation.replace(target, { resume: true })
    } else navigation.replace(target)
  }, [breakpoint, dismissNativeBackShellOverlay, mobileBackTarget, navigation, parentReturnPending, queryClient, accessEpoch, committedFrame.href])

  const hasNativeBackShellOverlay =
    !(breakpoint === "mobile" && checkpoint.surface === "detail")
    && userBarExtension.active !== "none"
  useNativeMobileBack({
    dismissShellOverlay: dismissNativeBackShellOverlay,
    hasShellOverlay: hasNativeBackShellOverlay,
    parentPath: mobileBackTarget,
    replacePath: goBackMobile,
  })

  useEffect(() => {
    if (userBarExtension.active === "inbox" && !inbox.open) {
      dispatchUserBarExtension({ type: "extension.close", extension: "inbox" })
    }
  }, [dispatchUserBarExtension, inbox.open, userBarExtension.active])

  useEffect(() => {
    if (userBarExtension.active !== "profile") return
    if (profile.profile?.data.userId === currentUser.id) return
    dispatchUserBarExtension({ type: "extension.close", extension: "profile" })
  }, [currentUser.id, dispatchUserBarExtension, profile.profile, userBarExtension.active])



  const navigationPush = navigation.push
  const navigatePath = useCallback((href: string) => {
    closeProfile?.()
    closePreview?.()
    onAttachmentPreviewOpenChange?.(false)
    onForwardedPreviewOpenChange?.(false)
    onActivePageOpenChange?.(false)
    navigationPush(href)
  }, [
    closePreview,
    closeProfile,
    navigationPush,
    onActivePageOpenChange,
    onAttachmentPreviewOpenChange,
    onForwardedPreviewOpenChange,
  ])

  const goBackMobileRef = useLatestRef(goBackMobile)
  const stableGoBackMobile = useCallback((target?: string) => {
    goBackMobileRef.current(target)
  }, [goBackMobileRef])

  const dismissBeforeUserSettingsRef = useLatestRef(() => {
    if (userBarExtension.active !== "none") dismissUserBarExtension()
  })
  const openProfileUserSettings = profile.openUserSettings
  const openUserSettingsFromShell = useCallback((initialTab?: UserSettingsInitialTab) => {
    dismissBeforeUserSettingsRef.current()
    openProfileUserSettings(initialTab)
  }, [dismissBeforeUserSettingsRef, openProfileUserSettings])

  useEffect(() => {
    getCommunityRuntime(queryClient).ui.actions.registerUiHandlers({
      previewImage: profile.previewImage,
      previewAttachment: profile.previewAttachment,
      previewForwardedMessages: profile.previewForwardedMessages,
      preloadMediaOverlays,
      openPage: profile.openPage,
      openProfile: profile.openProfile,
      openUserSettings: openUserSettingsFromShell,
      goBackMobile: stableGoBackMobile,
      navigatePath,
      replacePath: navigation.replace,
      navigate: rail.navigate,
      cancelPendingNavigation: navigation.cancelPendingNavigation,
    })
  }, [stableGoBackMobile, navigatePath, openUserSettingsFromShell, profile.openPage, profile.openProfile, profile.previewAttachment, profile.previewForwardedMessages, profile.previewImage, rail.navigate, navigation.cancelPendingNavigation, navigation.replace, queryClient])

  const routeContextValue = useMemo(
    () => ({ breakpoint, frame: committedFrame, navigation, ownerDeleteRouteScope, openInbox, notificationConsumer }),
    [breakpoint, committedFrame, navigation, ownerDeleteRouteScope, openInbox],
  )

  const hydratedClient = useHydratedClient()
  const shellScope = useShellThemeScope()
  const scopedThemeActive = hydratedClient
  const shellScopeDomProps = useMemo(
    () => (scopedThemeActive ? getThemeScopeDomProps(shellScope) : undefined),
    [scopedThemeActive, shellScope],
  )

  const desktopTabsLoadControl = useMemo(() => ({
    onFailure: () => {
      setDesktopTabBridge(null)
      void discoverDocumentUpdate({ reloadIfClean: true, force: true })
    },
  }), [])

  return (
    <CommunityRouteContext value={routeContextValue}>
    <MobilePageBackContext value={pageBackRegistry}>
    <DesktopTabsActionsContext value={desktopTabBridge}>
    <DesktopSlotContext value={slotId}>
    <ThemeScopeProvider scope={scopedThemeActive ? shellScope : null} mountPortalHost={scopedThemeActive}>
    {desktopNative && (
      <div
        data-slot="community-desktop-tabs-scope"
        {...shellScopeDomProps}
        className={cn(shellScopeDomProps?.className, "contents")}
      >
        <LazyDesktopTabsHost
          key={currentUser.id}
          loadControl={desktopTabsLoadControl}
          accountId={currentUser.id}
          frameHref={frameHref}
          frameTabId={frameTabId}
          onNavigate={navigation.pushDesktopTab}
          onBridgeChange={setDesktopTabBridge}
        />
      </div>
    )}
    <ShellFrameView
      awaitingDesktopSlot={frameTabId !== null && registeredBridge === undefined}
      mobileMotionRef={mobileMotionRef}
      breakpoint={breakpoint}
      checkpoint={checkpoint}
      routeCommitted={isPublishedNonStructuralCommit(committedFrame, navigation.publishedHref, navigation.pendingHref ?? navigation.publishedHref)}
      sidebar={sidebar}
      extraDialogs={extraDialogs}
      rail={rail}
      profile={profile}
      inbox={inbox}
      inboxOpening={inboxOpenRequest !== null}
      userBarExtension={userBarExtension}
      daemonUpdate={daemonUpdate}
      onUserBarInboxOpenChange={onUserBarInboxOpenChange}
      onUserBarOpenProfile={onUserBarOpenProfile}
      onUserBarOpenUpdate={onUserBarOpenUpdate}
      dismissUserBarExtension={dismissUserBarExtension}
    >
      {children}
    </ShellFrameView>
    </ThemeScopeProvider>
    </DesktopSlotContext>
    </DesktopTabsActionsContext>
    </MobilePageBackContext>
    </CommunityRouteContext>
  )
}
