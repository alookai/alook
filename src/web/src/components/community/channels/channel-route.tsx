"use client"
import { useAtom, useCreateAtom } from "@tanstack/react-store"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { ViewRecovery } from "@/lib/view-recovery"
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type ComponentProps, type RefObject } from "react"
import { useSearchParams } from "next/navigation"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import { toastApiError } from "@/lib/api/client"
import { ChannelHeaderSkeleton, type ChannelNotifLevel } from "@/components/community/channels/channel-header"
import { TextChannelSurface } from "@/components/community/channels/text-channel-surface"
import { ThreadChannelSurface } from "@/components/community/channels/thread-channel-surface"
import { ForumViewSkeleton } from "@/components/community/channels/forum/forum-view-skeleton"
import { CommunityChunkErrorBoundary } from "@/components/community/shell/community-chunk-error-boundary"
import { ConversationResolutionErrorFrame } from "@/components/community/channels/conversation-resolution-error-frame"
import {
  ConversationResolutionPendingFrame,
  PendingSkeletonHost,
} from "@/components/community/channels/conversation-resolution-pending-frame"
import { useChannelMemberViewModel } from "@/components/community/members/channel-member-view-model"
import { useReadOnlyChannelPosters } from "@/hooks/community/use-channel-posters"
import { ServerMemberProvider } from "@/hooks/community/server-member-context"
import { ConversationResourceProvider } from "@/hooks/community/conversation-resource-context"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { canManageServer, USE_SERVER_DEFAULT, type ChannelBotDefaultPermission, type ChannelPostingPolicy } from "@alook/shared"
import { resolveChannelInheritedNotification } from "@/lib/community/channels/default-notification-options"
import { commitCommunityChannelRoute } from "@/lib/community/navigation/last-community-route"
import { resolveChannelDisplayName } from "@/lib/community/channels/channel-display-name"
import { toChannelRefCandidate } from "@/lib/community/messages/channel-ref-extension"
import type { ChannelRefCandidateSource } from "@/components/community/messages/composer/composer-types"
import { useCurrentChannelId, useUiHandlers } from "@/stores/community"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useDesktopSlotId, useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useChannelRouteModel } from "@/hooks/community/use-channel-route-model"
import { useForumOpenerHint } from "@/hooks/community/use-forum-opener-hint"
import { useNotificationSettings } from "@/hooks/community/use-notification-settings"
import { useRenameChannel, useSetChannelNotif } from "@/hooks/community/mutations"
import { channelHref, normalizeCommunityHref, serverRootHref } from "@/lib/community/navigation/community-route"
import {
  resolveMobileThreadBackTarget,
  resolveSameServerBackgroundChannelId,
} from "@/lib/community/navigation/mobile-return-stack"
import { parsePositiveSeqParam } from "@/lib/community/messages/messages"
import type { Breakpoint } from "@/hooks/use-mobile"
import type { CommunityNavigationController } from "@/contexts/community/route-frame"
import { useCommunityRouteFrame } from "@/components/community/shell/community-route-context"
import { useCommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { useThreadOpenerRouteGate } from "@/hooks/community/thread-opener-read-handoff"
import { resolveConversationSubtype } from "@/lib/community/navigation/conversation-subtype"
import { MobilePage } from "@/components/community/shell/mobile-page"
import { ConversationActivityContext, ConversationPresentationContext, useConversationActivity, useConversationPresentation } from "@/contexts/view-activity"
import { useCanonicalMessagesById, useRouteChannelProjection } from "@/lib/community-db/projections"
import { useNativeSystemNotificationConversationDismissal } from "@/hooks/community/use-native-system-notifications"
import { tid } from "@/lib/community/testids"
import type { MessageHeaderTitleState } from "./message-header"

const LazyForumChannelSurface = createPreloadableLazy(
  () => import("../shell/community-me-routes-bundle").then(m => m.ForumChannelSurface),
  undefined, { view: ViewRecovery },
).Component

function ForumSurfaceFallback() {
  return (
    <>
      <ChannelHeaderSkeleton kind="forum" />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ForumViewSkeleton />
      </div>
    </>
  )
}

type RouteTarget = {
  serverId: string
  serverParam: string
  channelId: string
  searchParams: URLSearchParams
  routeCommitted: boolean
  anchorSeq: number | null
  silentAnchorRestore?: boolean
  resume: boolean
  routeModel: ReturnType<typeof useChannelRouteModel>
  currentUser: ReturnType<typeof useCurrentUser>
}

type ChannelRouteProps = {
  serverParam: string
  channelId: string
  targetHref?: string
  routeCommitted?: boolean
}

export function ChannelRoute(props: ChannelRouteProps) {
  const { breakpoint, navigation } = useCommunityRouteFrame()
  const focusedDesktop = useDesktopSlotId() !== null && breakpoint === "desktop"
  const [mobileInitialId, setMobileInitialId] = useState<string | null>(() => (breakpoint === "mobile" ? props.channelId : null))
  const enteringMobile = breakpoint === "mobile" && mobileInitialId === null
  if (enteringMobile) setMobileInitialId(props.channelId)
  const isMobileRoute = !focusedDesktop && (mobileInitialId !== null || breakpoint === "mobile")
  const initialId = mobileInitialId ?? props.channelId
  const identity = useRouteChannelProjection(props.channelId)
  const parentId = identity?.parentChannelId
  const [retained, setRetained] = useState({ current: props.channelId, previous: null as string | null })
  if (enteringMobile && (retained.current !== props.channelId || retained.previous !== null)) {
    setRetained({ current: props.channelId, previous: null })
  } else if (isMobileRoute && retained.current !== props.channelId) {
    setRetained({ current: props.channelId, previous: retained.current })
  }
  const previous = isMobileRoute && !enteringMobile
    ? (retained.current !== props.channelId ? retained.current : retained.previous)
    : null
  const currentHref = channelHref(props.serverParam, props.channelId)
  const threadBackTarget = parentId
    ? resolveMobileThreadBackTarget({
        returnHref: navigation.mobileReturnHref, fallbackParentPath: channelHref(props.serverParam, parentId), currentHref,
      })
    : null
  const visibleBackgroundId = threadBackTarget
    ? resolveSameServerBackgroundChannelId(threadBackTarget, decodeURIComponent(props.serverParam), props.channelId)
    : null
  const backgroundId = isMobileRoute ? (parentId ? visibleBackgroundId : (identity === undefined ? previous : null)) : null
  const ids = backgroundId && backgroundId !== props.channelId ? [backgroundId, props.channelId] : [props.channelId]
  return <>{ids.map(id => <ConversationActivityContext key={!isMobileRoute || id === initialId ? "initial" : id} value={id === props.channelId}>
    <ConversationPresentationContext value={id === props.channelId}>
      <ChannelRouteLayer {...props} channelId={id} foreground={id === props.channelId}
        backgroundVisible={visibleBackgroundId !== null && id === visibleBackgroundId}
        routeCommitted={id === props.channelId ? props.routeCommitted : true}
        targetHref={id === props.channelId ? props.targetHref : channelHref(props.serverParam, id)} />
    </ConversationPresentationContext>
  </ConversationActivityContext>)}</>
}

function ChannelRouteLayer({ serverParam, channelId, targetHref, routeCommitted = true, backgroundVisible = true, foreground = true }: {
  serverParam: string
  channelId: string
  targetHref?: string
  routeCommitted?: boolean
  backgroundVisible?: boolean
  foreground?: boolean
}) {
  const committedSearch = useSearchParams()
  const search = targetHref === undefined ? committedSearch.toString() : normalizeCommunityHref(targetHref).search
  const searchParams = useMemo(() => new URLSearchParams(search), [search])
  const serverId = decodeURIComponent(serverParam)
  const currentUser = useCurrentUser()
  const { navigation } = useCommunityRouteFrame()
  const matchingIntent = navigation.entryIntent && normalizeCommunityHref(navigation.entryIntent.href).pathname === channelHref(serverParam, channelId) ? navigation.entryIntent : null
  const resume = matchingIntent?.resume === true
  const entryIntent = resume ? null : matchingIntent
  const routeAnchorSeq = parsePositiveSeqParam(searchParams.get("seq")) ?? null
  const intentAnchorSeq = entryIntent ? (parsePositiveSeqParam(new URLSearchParams(normalizeCommunityHref(entryIntent.href).search).get("seq")) ?? null) : undefined
  const desktopTabs = useOptionalDesktopTabActions()
  const canonicalRouteKey = `/c/channels/${encodeURIComponent(serverId)}/${encodeURIComponent(channelId)}`
  const silentTabAnchorSeq = routeAnchorSeq === null && intentAnchorSeq === undefined ? (desktopTabs?.peekSilentRestoreAnchorSeq(canonicalRouteKey) ?? null) : null
  const scope = JSON.stringify([currentUser.id, serverId, channelId])
  const [captured, setCaptured] = useAtom(useCreateAtom({ scope, anchorSeq: routeAnchorSeq ?? silentTabAnchorSeq, silent: routeAnchorSeq === null && silentTabAnchorSeq !== null }))
  const anchorSeq = intentAnchorSeq !== undefined ? intentAnchorSeq
    : routeAnchorSeq ?? silentTabAnchorSeq ?? (captured.scope === scope ? captured.anchorSeq : null)
  const silentAnchorRestore = intentAnchorSeq === undefined && routeAnchorSeq === null && (silentTabAnchorSeq !== null || (captured.scope === scope && captured.silent))
  useLayoutEffect(() => {
    if (silentTabAnchorSeq !== null && routeCommitted) desktopTabs?.clearSilentRestoreAnchorSeq(canonicalRouteKey)
    if (resume && captured.scope === scope) return
    if (!entryIntent && routeAnchorSeq === null && silentTabAnchorSeq === null && routeCommitted && captured.scope === scope) return
    const next = intentAnchorSeq !== undefined ? intentAnchorSeq : (routeAnchorSeq ?? silentTabAnchorSeq)
    const nextSilent = intentAnchorSeq === undefined && routeAnchorSeq === null && silentTabAnchorSeq !== null
    setCaptured(current => (
      (current.scope === scope && current.anchorSeq === next && current.silent === nextSilent)
      || (current.anchorSeq === null && next === null && !current.silent && !nextSilent)
        ? current : { scope, anchorSeq: next, silent: nextSilent }
    ))
  }, [canonicalRouteKey, desktopTabs, resume, scope, captured.scope, entryIntent, intentAnchorSeq, routeAnchorSeq, silentTabAnchorSeq, routeCommitted, setCaptured])
  const routeModel = useChannelRouteModel(serverId, serverParam, channelId, currentUser.id, anchorSeq, searchParams.get("tag"), routeCommitted)
  const content = <ChannelRouteFrame key={currentUser.id}
    serverId={serverId} serverParam={serverParam} channelId={channelId}
    searchParams={searchParams} routeCommitted={routeCommitted} resume={resume}
    routeModel={routeModel} anchorSeq={anchorSeq} silentAnchorRestore={silentAnchorRestore} currentUser={currentUser} />
  const parentChannelId = routeModel.layoutHint.parentChannelId
  const fallbackParentPath = parentChannelId ? channelHref(serverParam, parentChannelId) : serverRootHref(serverParam)
  const mobileParentPath = parentChannelId && foreground
    ? resolveMobileThreadBackTarget({
        returnHref: navigation.mobileReturnHref, fallbackParentPath, currentHref: channelHref(serverParam, channelId),
      })
    : fallbackParentPath
  return <MobilePage active={foreground} backgroundVisible={backgroundVisible} parentPath={mobileParentPath}>{content}</MobilePage>
}

function ChannelRouteFrame(target: RouteTarget) {
  const { serverId, serverParam, channelId, searchParams, routeModel, currentUser } = target
  const { navigation, breakpoint } = useCommunityRouteFrame()
  const focusedDesktop = useDesktopSlotId() !== null && breakpoint === "desktop"
  const openInTab = useOptionalDesktopTabActions()?.openInTab
  const isThread = routeModel.skeletonSubtype === "thread"
    || (routeModel.routeLifecycle === "ready" && routeModel.isChild)
  const conversationSubtype = isThread ? "thread" : routeModel.skeletonSubtype
  const resolvingLayout = routeModel.routeLifecycle === "pending" && routeModel.skeletonSubtype === "unknown" && !routeModel.metadataError
  const navigationRef = useLatestRef(navigation)
  const enterThread = useCallback((id: string) => {
    if (id !== channelId) startAnalyticsTimer("nav", "thread.open", { surface: "open", preserve: "create", matchId: id })
    const href = channelHref(serverParam, id)
    if (focusedDesktop) { openInTab?.(href, { activate: true }); return }
    navigationRef.current.push(href)
  }, [channelId, focusedDesktop, navigationRef, openInTab, serverParam])
  const targetHref = `${channelHref(serverParam, channelId)}${searchParams.size ? `?${searchParams}` : ""}`
  const parentRouteActive = useConversationActivity()
  const targetActivityActive = parentRouteActive && target.routeCommitted
  const shareServerMembers = Boolean(
    (routeModel.server || routeModel.entryIsPrivate === false) && routeModel.routeLifecycle === "ready"
    && (target.routeCommitted || (target.resume && routeModel.isForum && routeModel.routeHydrated)),
  )

  return (
    <div data-community-target-href={targetHref} className="flex min-h-0 min-w-0 flex-1 flex-col max-sm:fixed max-sm:inset-0 max-sm:z-20 max-sm:bg-background">
      <ServerMemberProvider serverId={serverId} currentUserId={currentUser.id} enabled={shareServerMembers}>
        <main
          data-testid={isThread ? tid.threadSplit : undefined}
          data-layout={resolvingLayout ? "pending" : "full"}
          data-community-conversation-subtype={conversationSubtype === "unknown" ? undefined : conversationSubtype}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background"
        >
          <section
            data-alook={isThread ? "thread-panel" : undefined}
            data-testid={isThread ? tid.threadSplitPanel : undefined}
            aria-label={isThread ? "Thread" : "Conversation"}
            className="flex min-h-0 min-w-0 flex-1 flex-col"
          >
            <ConversationActivityContext value={targetActivityActive}>
              <ChannelTargetPane
                key={JSON.stringify([currentUser.id, serverId, channelId])}
                {...target}
                breakpoint={breakpoint}
                navigationRef={navigationRef}
                onOpenChild={enterThread}
              />
            </ConversationActivityContext>
          </section>
        </main>
      </ServerMemberProvider>
    </div>
  )
}

function QualifiedThreadSurface({ routeLifecycle, serverId, serverParam, ...props }: Omit<ComponentProps<typeof ThreadChannelSurface>, "serverId" | "serverParam"> & {
  serverId: string
  serverParam: string
  routeLifecycle: RouteTarget["routeModel"]["routeLifecycle"]
}) {
  const threadOpenerHandoff = useThreadOpenerRouteGate({
    serverId,
    childChannelId: props.channelId,
    parentChannelId: props.parentChannelId,
    openerMessageId: props.parentMessageId,
    lifecycle: routeLifecycle,
  })
  return <ThreadChannelSurface {...props} serverId={serverId} serverParam={serverParam} threadOpenerHandoff={threadOpenerHandoff} />
}

type ChannelTargetPaneProps = RouteTarget & {
  breakpoint: Breakpoint
  navigationRef: RefObject<CommunityNavigationController>
  onOpenChild: (id: string) => void
}

function ChannelRouteReadyEffects({
  userId,
  serverId,
  channelId,
  readyWithoutChannelMatch,
}: {
  userId: string
  serverId: string
  channelId: string
  readyWithoutChannelMatch: boolean
}) {
  const currentChannelId = useCurrentChannelId()
  const clientReady = readyWithoutChannelMatch && currentChannelId === channelId
  useNativeSystemNotificationConversationDismissal(userId, { kind: "server", serverId, channelId }, clientReady)
  useEffect(() => {
    if (!clientReady) return
    commitCommunityChannelRoute(userId, serverId, channelId)
  }, [clientReady, channelId, userId, serverId])
  return null
}

function ChannelTargetPane({
  serverId, serverParam, channelId, searchParams, routeCommitted,
  routeModel, anchorSeq, silentAnchorRestore = false, currentUser, breakpoint, navigationRef, onOpenChild,
}: ChannelTargetPaneProps) {
  const active = useConversationActivity()
  const presented = useConversationPresentation()
  const uiHandlers = useUiHandlers()
  const currentServer = routeModel.server
  const channelInServer = routeModel.channel
  const currentChannelMeta = routeModel.currentChannelMeta
  const isForum = routeModel.isForum
  const isChildChannel = routeModel.isChild
  const isForumPostChild = routeModel.isForumPostChild
  const isNotifyUnit = routeModel.isNotifyUnit
  const titleIdentity = useRouteChannelProjection(channelId)
  const forumTitleAuthorized = presented && isForumPostChild && routeModel.routeHydrated
    && !!currentChannelMeta?.parentMessageId
  const forumTitleEnabled = forumTitleAuthorized && routeModel.windowReady
  const forumOpenerIds = useMemo(
    () => (forumTitleAuthorized && currentChannelMeta?.parentMessageId ? [currentChannelMeta.parentMessageId] : []),
    [currentChannelMeta?.parentMessageId, forumTitleAuthorized],
  )
  const cachedForumOpenerMessages = useCanonicalMessagesById(forumOpenerIds)
  const cachedForumOpener = forumTitleAuthorized && currentChannelMeta?.parentMessageId
    ? cachedForumOpenerMessages?.get(currentChannelMeta.parentMessageId)
    : undefined
  const forumPostOpener = useForumOpenerHint(serverId, currentChannelMeta?.parentMessageId, forumTitleEnabled)
  const resolvedForumOpenerContent = forumPostOpener.data?.content
    ?? (typeof cachedForumOpener?.content === "string" ? cachedForumOpener.content : null)
  const channelTitleState: MessageHeaderTitleState = (() => {
    if (isForumPostChild) {
      if (resolvedForumOpenerContent != null) return "ready"
      if (!currentChannelMeta?.parentMessageId) return "unavailable"
      if (!forumTitleEnabled) return "pending"
      return forumPostOpener.isError || forumPostOpener.isSuccess ? "unavailable" : "pending"
    }
    const name = titleIdentity ? titleIdentity.name : channelInServer?.name ?? currentChannelMeta?.name
    return name != null ? "ready" : titleIdentity ? "unavailable" : "pending"
  })()
  const channelName = useMemo(() => resolveChannelDisplayName({
    forumPostTitle: isForumPostChild ? resolvedForumOpenerContent : null,
    topLevelName: channelInServer?.name,
    childChannelName: isForumPostChild ? null : currentChannelMeta?.name,
    forumListName: null,
    threadListName: null,
    fallback: isForumPostChild ? "Post" : "channel",
  }), [channelInServer, currentChannelMeta, resolvedForumOpenerContent, isForumPostChild])
  const memberViewModel = useChannelMemberViewModel({
    serverId,
    channelId,
    channelName,
    currentServer,
    entryIsPrivate: routeModel.entryIsPrivate,
    serverError: routeModel.serverError,
    retryingServer: routeModel.retryingServer,
    onRetryServer: routeModel.retryServer,
    channelInServer,
    currentChannelMeta,
    isChildChannel,
    isNotifyUnit,
    currentUser,
    accessAllowed: presented && routeCommitted && routeModel.routeLifecycle === "ready",
    routeActive: active,
    roleDisplayAllowed: routeModel.routeLifecycle === "ready" && routeModel.routeHydrated,
  })
  const {
    composerMembers: rawComposerMembers,
    composerMentionCandidates,
    memberPanelProps,
    manageMembersDialog,
    resolveUserName,
    myRole,
    isPrivate,
    canShowLeaveChannel,
    onLeaveChannel,
  } = memberViewModel

  const effectivePostingPolicy: ChannelPostingPolicy = isChildChannel
    ? (routeModel.parent?.postingPolicy ?? channelInServer?.postingPolicy ?? "everyone")
    : (channelInServer?.postingPolicy ?? "everyone")
  const effectiveBotDefaultPermission: ChannelBotDefaultPermission = isChildChannel
    ? (routeModel.parent?.botDefaultPermission ?? channelInServer?.botDefaultPermission ?? "write")
    : (channelInServer?.botDefaultPermission ?? "write")
  const posterAnchorChannelId = isChildChannel
    ? (currentChannelMeta?.parentChannelId ?? channelId)
    : channelId
  const renameChannel = useRenameChannel()
  const handleSetBotDefaultPermission = useCallback((permission: ChannelBotDefaultPermission) => {
    if (isChildChannel) return
    void renameChannel
      .mutateAsync({ serverId, channelId, botDefaultPermission: permission })
      .catch((error) => toastApiError(error, "Failed to update bot permissions"))
  }, [channelId, isChildChannel, renameChannel, serverId])
  const {
    isReadOnlyChannel,
    canPost: canPostInChannel,
    canManagePosters,
    noAccessUserIds,
    readOnlyPosters,
  } = useReadOnlyChannelPosters({
    anchorChannelId: posterAnchorChannelId,
    postingPolicy: effectivePostingPolicy,
    botDefaultPermission: effectiveBotDefaultPermission,
    isChildChannel,
    isPrivate,
    viewerUserId: currentUser.id,
    viewerRole: myRole,
    entryCanSend: routeModel.entryCanSend,
    enabled: presented && routeModel.routeLifecycle === "ready",
    onSetBotDefaultPermission: isChildChannel ? undefined : handleSetBotDefaultPermission,
    botDefaultPermissionPending: Boolean(renameChannel.isPending),
  })
  const preview = useCommunityPreviewNavigation()
  const composerMembers = useMemo(
    () => (noAccessUserIds.size === 0
      ? rawComposerMembers
      : rawComposerMembers.filter((member) => !noAccessUserIds.has(member.userId))),
    [noAccessUserIds, rawComposerMembers],
  )
  const resolvedMemberPanelProps = useMemo(
    () => (readOnlyPosters ? { ...memberPanelProps, readOnlyPosters } : memberPanelProps),
    [memberPanelProps, readOnlyPosters],
  )
  const channelRefCandidates = useMemo(() => {
    if (!currentServer) return []
    return currentServer.categories
      .flatMap((category) => category.channels)
      .map((channel) => toChannelRefCandidate(currentServer, channel))
  }, [currentServer])
  const channelRefCandidateSource = useMemo<ChannelRefCandidateSource | undefined>(() => {
    if (currentServer) return undefined
    return routeModel.serverError && !routeModel.retryingServer
      ? { loading: false, failed: true, retry: routeModel.retryServer }
      : { loading: true, failed: false }
  }, [currentServer, routeModel.retryServer, routeModel.retryingServer, routeModel.serverError])
  const notifs = useNotificationSettings(false)
  const channelNotif = notifs.channel
  const channelInheritedNotif = resolveChannelInheritedNotification({ userServerLevel: notifs.server?.[serverId], channelDefaultLevel: channelInServer?.defaultNotificationLevel ?? titleIdentity?.defaultNotificationLevel ?? null, serverDefaultLevel: currentServer?.defaultNotificationLevel ?? null })
  const threadInheritedNotif = resolveChannelInheritedNotification({ userParentLevel: currentChannelMeta?.parentChannelId ? channelNotif[currentChannelMeta.parentChannelId] : undefined, userServerLevel: notifs.server?.[serverId], parentDefaultLevel: routeModel.parent?.defaultNotificationLevel ?? null, serverDefaultLevel: currentServer?.defaultNotificationLevel ?? null })
  const { mutate: setChannelNotif } = useSetChannelNotif()

  const slotId = useDesktopSlotId()
  const closeActiveTab = useOptionalDesktopTabActions()?.closeActiveTab
  const navigateAfterLeave = useCallback((href: string) => {
    if (slotId !== null && breakpoint === "desktop") { closeActiveTab?.({ force: true }); return }
    uiHandlers.goBackMobile(href)
  }, [breakpoint, closeActiveTab, slotId, uiHandlers])
  const navigateServerRoot = useCallback(() => {
    navigateAfterLeave(serverRootHref(serverParam))
  }, [navigateAfterLeave, serverParam])
  const navigateParent = useCallback(() => {
    const parentChannelId = currentChannelMeta?.parentChannelId ?? routeModel.layoutHint.parentChannelId
    if (!parentChannelId) return
    const fallbackParentPath = channelHref(serverParam, parentChannelId)
    navigateAfterLeave(breakpoint === "mobile"
      ? resolveMobileThreadBackTarget({
          returnHref: navigationRef.current.mobileReturnHref, fallbackParentPath, currentHref: channelHref(serverParam, channelId),
        })
      : fallbackParentPath)
  }, [
    breakpoint, channelId, currentChannelMeta?.parentChannelId, navigateAfterLeave,
    navigationRef, routeModel.layoutHint.parentChannelId, serverParam,
  ])
  const setNotificationLevel = useCallback((level: ChannelNotifLevel) => {
    setChannelNotif({ channelId, level }, {
      onError: (error) => toastApiError(error, "Failed to update notification level"),
    })
  }, [channelId, setChannelNotif])
  const openProfile = useCallback<OpenProfile>((name, e, discriminator, userId) => {
    uiHandlers.openProfile?.(name, e, discriminator, userId)
  }, [uiHandlers])

  const channelHydrated = routeModel.routeLifecycle === "ready" && routeModel.routeHydrated
  const readyWithoutChannelMatch = active && routeCommitted && channelHydrated && routeModel.windowReady

  const subtype = resolveConversationSubtype({
    routeLifecycle: routeModel.routeLifecycle,
    accessAllowed: routeModel.routeHydrated,
    isChild: isChildChannel,
    isForum,
    structuralHint: routeModel.skeletonSubtype,
  })

  const content = (() => {
    if (routeModel.metadataError) {
      return <ConversationResolutionErrorFrame source="channel_metadata" error={routeModel.metadataErrorDetail} retrying={routeModel.retryingMetadata} onRetry={() => { void routeModel.retryMetadata() }} />
    }
    if (subtype === "unknown") return <ConversationResolutionPendingFrame />
    if (subtype === "thread") {
      return (
        <PendingSkeletonHost
          scopeKey={`thread:${serverId}:${channelId}`}
          hydrated={channelHydrated}
          contentReady={routeModel.windowReady}
          pendingFallback={<ConversationResolutionPendingFrame subtype="thread" embedded />}
        >
          {({ wrapHydrated }) => wrapHydrated(
            <QualifiedThreadSurface
              channelId={channelId}
              serverId={serverId}
              serverParam={serverParam}
              channelName={channelName}
              channelTitleState={channelTitleState}
              onRetryTitle={forumTitleEnabled && channelTitleState === "unavailable"
                ? () => { void forumPostOpener.refetch({ cancelRefetch: false }) } : undefined}
              retryingTitle={forumPostOpener.isFetching}
              viewer={currentUser}
              canManagePins={canManageServer(myRole)}
              anchorSeq={anchorSeq}
              silentAnchorRestore={silentAnchorRestore}
              parentChannelId={currentChannelMeta?.parentChannelId ?? null}
              parentMessageId={currentChannelMeta?.parentMessageId ?? null}
              parentIsForum={isForumPostChild}
              routeLifecycle={routeCommitted && routeModel.windowReady ? routeModel.routeLifecycle : "pending"}
              canRenameThread={canManageServer(myRole)}
              onNavigateParent={navigateParent}
              isPrivate={isPrivate}
              isReadOnly={isReadOnlyChannel}
              canPost={canPostInChannel && routeModel.archivedPostCanSend !== false}
              canManagePosters={canManagePosters}
              canShowLeaveChannel={canShowLeaveChannel}
              onLeaveChannel={onLeaveChannel}
              notificationLevel={(channelNotif[channelId] as ChannelNotifLevel) ?? USE_SERVER_DEFAULT}
              inheritedNotificationLevel={threadInheritedNotif.level}
              defaultNotificationHint={threadInheritedNotif.defaultHint}
              onSetNotificationLevel={setNotificationLevel}
              composerMembers={composerMembers}
              composerMentionCandidates={composerMentionCandidates}
              channelRefCandidates={channelRefCandidates}
              channelRefCandidateSource={channelRefCandidateSource}
              memberPanelProps={resolvedMemberPanelProps}
              manageMembersDialog={manageMembersDialog}
              uiHandlers={uiHandlers}
              onOpenChild={onOpenChild}
              onOpenProfile={openProfile}
              resolveUserName={resolveUserName}
              embedded
              deferColdSwitchMount={!preview && breakpoint === "desktop"}
            />,
          )}
        </PendingSkeletonHost>
      )
    }
    if (subtype === "forum") {
      return (
        <PendingSkeletonHost
          scopeKey={`forum:${serverId}:${channelId}`}
          hydrated={channelHydrated}
          pendingFallback={<ConversationResolutionPendingFrame subtype="forum" />}
        >
          {({ suppressSuspenseFallback, settleOnError, wrapHydrated }) => (
            <CommunityChunkErrorBoundary resetKey={`${serverId}:${channelId}:forum`} onError={settleOnError}>
              <LazyForumChannelSurface
                loadControl={{ scope: channelId, onFailure: settleOnError, onSlow: settleOnError, wrapReady: wrapHydrated,
                  fallback: suppressSuspenseFallback ? null : <ForumSurfaceFallback /> }}
                serverId={serverId}
                channelId={channelId}
                channelName={channelName}
                channelTitleState={channelTitleState}
                routeTag={searchParams.get("tag")}
                onSelectTag={(tag) => {
                  const next = new URLSearchParams(searchParams)
                  next.set("tag", tag === "All" ? "" : tag)
                  navigationRef.current.replace(`${channelHref(serverParam, channelId)}?${next}`)
                }}
                viewer={currentUser}
                viewerRole={myRole}
                onNavigateParent={navigateServerRoot}
                isPrivate={isPrivate}
                isReadOnly={isReadOnlyChannel}
                canPost={canPostInChannel}
                canManagePosters={canManagePosters}
                canShowLeaveChannel={canShowLeaveChannel}
                onLeaveChannel={onLeaveChannel}
                notificationLevel={(channelNotif[channelId] as ChannelNotifLevel) ?? USE_SERVER_DEFAULT}
                inheritedNotificationLevel={channelInheritedNotif.level}
                defaultNotificationHint={channelInheritedNotif.defaultHint}
                onSetNotificationLevel={setNotificationLevel}
                composerMembers={composerMembers}
                composerMentionCandidates={composerMentionCandidates}
                channelRefCandidates={channelRefCandidates}
                channelRefCandidateSource={channelRefCandidateSource}
                memberPanelProps={resolvedMemberPanelProps}
                manageMembersDialog={manageMembersDialog}
                onOpenPost={onOpenChild}
                onOpenProfile={openProfile}
              />
            </CommunityChunkErrorBoundary>
          )}
        </PendingSkeletonHost>
      )
    }
    return (
      <PendingSkeletonHost
        scopeKey={`text:${serverId}:${channelId}`}
        hydrated={channelHydrated}
        contentReady={routeModel.windowReady}
        pendingFallback={<ConversationResolutionPendingFrame subtype="text" />}
      >
        {({ wrapHydrated }) => wrapHydrated(
          <TextChannelSurface
            channelId={channelId}
            serverId={serverId}
            serverParam={serverParam}
            channelName={channelName}
            channelTitleState={channelTitleState}
            viewer={currentUser}
            canManagePins={canManageServer(myRole)}
            anchorSeq={anchorSeq}
            silentAnchorRestore={silentAnchorRestore}
            onNavigateParent={navigateServerRoot}
            isPrivate={isPrivate}
            isReadOnly={isReadOnlyChannel}
            canPost={canPostInChannel}
            canManagePosters={canManagePosters}
            canShowLeaveChannel={canShowLeaveChannel}
            onLeaveChannel={onLeaveChannel}
            notificationLevel={(channelNotif[channelId] as ChannelNotifLevel) ?? USE_SERVER_DEFAULT}
            inheritedNotificationLevel={channelInheritedNotif.level}
            defaultNotificationHint={channelInheritedNotif.defaultHint}
            onSetNotificationLevel={setNotificationLevel}
            composerMembers={composerMembers}
            composerMentionCandidates={composerMentionCandidates}
            channelRefCandidates={channelRefCandidates}
            channelRefCandidateSource={channelRefCandidateSource}
            memberPanelProps={resolvedMemberPanelProps}
            manageMembersDialog={manageMembersDialog}
            uiHandlers={uiHandlers}
            onOpenThread={onOpenChild}
            onOpenProfile={openProfile}
            resolveUserName={resolveUserName}
            breakpoint={breakpoint}
            deferColdSwitchMount={!preview && breakpoint === "desktop"}
          />,
        )}
      </PendingSkeletonHost>
    )
  })()

  return (
    <ConversationResourceProvider value={routeModel.sharedResource}>
      <ChannelRouteReadyEffects
        userId={currentUser.id}
        serverId={serverId}
        channelId={channelId}
        readyWithoutChannelMatch={readyWithoutChannelMatch}
      />
      {content}
    </ConversationResourceProvider>
  )
}
