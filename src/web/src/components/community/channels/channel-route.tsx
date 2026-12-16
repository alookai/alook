"use client"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { lazy, memo, Suspense, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useSearchParams } from "next/navigation"
import { toastApiError } from "@/lib/api/client"
import { ChannelHeaderSkeleton, type ChannelNotifLevel } from "@/components/community/channels/channel-header"
import { TextChannelSurface } from "@/components/community/channels/text-channel-surface"
import { ThreadChannelSurface } from "@/components/community/channels/thread-channel-surface"
import { ThreadSplitView } from "@/components/community/channels/thread-split-view"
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
import { useCurrentChannelId, useUiHandlers } from "@/stores/community"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useChannelRouteModel } from "@/hooks/community/use-channel-route-model"
import { useForumOpenerHint } from "@/hooks/community/use-forum-opener-hint"
import { useNotificationSettings } from "@/hooks/community/use-notification-settings"
import { useRenameChannel, useSetChannelNotif } from "@/hooks/community/mutations"
import { channelHref, normalizeCommunityHref, serverRootHref } from "@/lib/community/navigation/community-route"
import { parsePositiveSeqParam } from "@/lib/community/messages/messages"
import type { Breakpoint } from "@/hooks/use-mobile"
import type { CommunityNavigationController } from "@/contexts/community/route-frame"
import { useCommunityRouteFrame } from "@/components/community/shell/community-route-context"
import {
  THREAD_OPENER_HANDOFF_PARAM,
  useThreadOpenerRouteGate,
} from "@/hooks/community/thread-opener-read-handoff"
import { getThreadOpenerReservationHandoff } from "@/hooks/community/inbox-read-reservation"
import { useThreadSplitMode } from "@/hooks/community/use-thread-split-mode"
import { useSplitParentChannel, type SplitParentChannelStatus } from "@/hooks/community/use-split-parent-channel"
import { resolveConversationSubtype } from "@/lib/community/navigation/conversation-subtype"
import { MobilePage } from "@/components/community/shell/mobile-page"
import { ConversationActivityContext, ConversationPresentationContext, useConversationActivity, useConversationPresentation } from "@/contexts/view-activity"
import { useCanonicalMessagesById, useRouteChannelProjection } from "@/lib/community-db/projections"
import { useNativeSystemNotificationConversationDismissal } from "@/hooks/community/use-native-system-notifications"
import type { NavigationChannel } from "@/lib/community/models/navigation"
import type { MessageHeaderTitleState } from "./message-header"

const THREAD_VIEW_PARAM = "threadView"

const loadChannelSecondarySurfacesBundle = () => import("../shell/community-me-routes-bundle")

function loadForumChannelSurface() {
  return loadChannelSecondarySurfacesBundle()
    .then((m) => ({ default: m.ForumChannelSurface }))
    .catch((error: unknown) => {
      LazyForumChannelSurface = lazy(loadForumChannelSurface)
      throw error
    })
}

function loadThreadSplitParentSurface() {
  return loadChannelSecondarySurfacesBundle()
    .then((m) => ({ default: m.ThreadSplitParentSurface }))
    .catch((error: unknown) => {
      LazyThreadSplitParentSurface = lazy(loadThreadSplitParentSurface)
      throw error
    })
}

let LazyForumChannelSurface = lazy(loadForumChannelSurface)
let LazyThreadSplitParentSurface = lazy(loadThreadSplitParentSurface)

function resetLazyChannelSurfaces() {
  LazyForumChannelSurface = lazy(loadForumChannelSurface)
  LazyThreadSplitParentSurface = lazy(loadThreadSplitParentSurface)
}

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
  const { breakpoint } = useCommunityRouteFrame()
  const [mobileSeen, setMobileSeen] = useState(breakpoint === "mobile")
  if (breakpoint === "mobile" && !mobileSeen) setMobileSeen(true)
  const [initialId, setInitialId] = useState(props.channelId)
  if (!mobileSeen && breakpoint !== "mobile" && initialId !== props.channelId) setInitialId(props.channelId)
  const identity = useRouteChannelProjection(props.channelId)
  const parentId = identity?.parentChannelId
  const [retained, setRetained] = useState({ current: props.channelId, previous: null as string | null })
  if (retained.current !== props.channelId) setRetained({ current: props.channelId, previous: retained.current })
  const previous = retained.current !== props.channelId ? retained.current : retained.previous
  const backgroundId = mobileSeen || breakpoint === "mobile" ? parentId ?? (identity === undefined ? previous : null) : null
  const ids = backgroundId && backgroundId !== props.channelId ? [backgroundId, props.channelId] : [props.channelId]
  return <>{ids.map(id => <ConversationActivityContext key={!mobileSeen && breakpoint !== "mobile" || id === initialId ? "initial" : id} value={id === props.channelId}>
    <ConversationPresentationContext value={id === props.channelId}>
      <ChannelRouteLayer {...props} channelId={id} foreground={id === props.channelId} backgroundVisible={id === parentId} routeCommitted={id === props.channelId ? props.routeCommitted : true} targetHref={id === props.channelId ? props.targetHref : channelHref(props.serverParam, id)} />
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
  return <MobilePage active={foreground} backgroundVisible={backgroundVisible}
    parentPath={routeModel.layoutHint.parentChannelId ? channelHref(serverParam, routeModel.layoutHint.parentChannelId) : serverRootHref(serverParam)}>
    {content}
  </MobilePage>
}

type RetainedDesktopParent = {
  viewerId: string
  serverId: string
  channelId: string
  channelName: string
  isForum: boolean
  entryCanSend?: boolean
}

function SplitParentChannelGuard({
  active,
  serverId,
  channelId,
  onIdentity,
  onStatus,
  retryRef,
}: {
  active: boolean
  serverId: string
  channelId: string
  onIdentity?: (parentId: string, confirmed: boolean) => void
  onStatus: (status: SplitParentChannelStatus | null) => void
  retryRef: { current: (() => Promise<void> | void) | null }
}) {
  useSplitParentChannel({ active, serverId, channelId, onIdentity, onStatus, retryRef })
  return null
}

function ChannelRouteFrame(target: RouteTarget) {
  const { serverId, serverParam, channelId, searchParams, routeModel, currentUser } = target
  const presented = useConversationPresentation()
  const parentChannelId = routeModel.layoutHint.parentChannelId
  const server = routeModel.server
  const parent = parentChannelId ? (routeModel.parent?.id === parentChannelId ? routeModel.parent
    : server?.categories.flatMap(category => category.channels).find(channel => channel.id === parentChannelId && !channel.pending))
    ?? { id: parentChannelId, name: "", active: false, unread: false } : null
  const { navigation, breakpoint } = useCommunityRouteFrame()
  const isThread = routeModel.skeletonSubtype === "thread"
    || routeModel.routeLifecycle === "ready" && routeModel.isChild
  const isTopLevelReadyOrHinted = !isThread
    && !routeModel.metadataError
    && (
      (routeModel.routeLifecycle === "ready" && routeModel.routeHydrated)
      || routeModel.skeletonSubtype === "text"
      || routeModel.skeletonSubtype === "forum"
    )
  const primaryInParent = isTopLevelReadyOrHinted
  const { modeMarkerRef, mode } = useThreadSplitMode({
    breakpoint,
    enabled: isThread || (presented && primaryInParent),
    forceFullscreen: searchParams.get(THREAD_VIEW_PARAM) === "full",
  })
  const uiHandlers = useUiHandlers()
  const split = isThread && mode === "split"
  const layoutPending = isThread && mode === "pending"
  const queryClient = useQueryClient()
  const openerNonce = searchParams.get(THREAD_OPENER_HANDOFF_PARAM)
  const armedOpener = openerNonce ? getThreadOpenerReservationHandoff(queryClient, openerNonce) : null
  const inboxOpener = armedOpener?.serverId === serverId && armedOpener.childChannelId === channelId
    ? armedOpener : null
  const [parentReadEntry, setParentReadEntry] = useState({ serverId, channelId, inboxOpener, activated: false })
  // The exact opener can be claimed before the parent list reports its first intersections.
  // Keep the pause for this entry after the handoff removes its URL parameter.
  const needsParentReadReset = (
    (parentReadEntry.serverId !== serverId || parentReadEntry.channelId !== channelId)
    && (parentReadEntry.inboxOpener !== null || parentReadEntry.activated || inboxOpener !== null)
  ) || Boolean(inboxOpener && parentReadEntry.inboxOpener?.nonce !== inboxOpener.nonce)
  if (needsParentReadReset) {
    setParentReadEntry({ serverId, channelId, inboxOpener, activated: false })
  }
  const parentReadPaused = parentReadEntry.serverId === serverId
    && parentReadEntry.channelId === channelId
    && !!parentReadEntry.inboxOpener
    && parentReadEntry.inboxOpener.parentChannelId === parentChannelId
    && !parentReadEntry.activated
  const resumeParentRead = useCallback(() => {
    setParentReadEntry(current => current.activated ? current : { ...current, activated: true })
  }, [])
  const [parentIdentity, setParentIdentity] = useAtom(useCreateAtom<{ serverId: string; id: string; confirmed: boolean } | null>(null))
  const onParentIdentity = useCallback((id: string, confirmed: boolean) => {
    setParentIdentity((current) => current?.serverId === serverId && current.id === id && current.confirmed === confirmed ? current : { serverId, id, confirmed })
  }, [serverId, setParentIdentity])
  const [retainedDesktopParent, setRetainedDesktopParent] = useState<RetainedDesktopParent | null>(null)
  const preserveMountedParent = Boolean(
    presented
    && breakpoint === "desktop"
    && isThread
    && (split || layoutPending)
    && parent
    && retainedDesktopParent
    && retainedDesktopParent.viewerId === currentUser.id
    && retainedDesktopParent.serverId === serverId
    && retainedDesktopParent.channelId === parent.id,
  )
  if (primaryInParent && presented && breakpoint === "desktop") {
    const nextChannelName = routeModel.channel?.name ?? ""
    const nextIsForum = routeModel.channel ? routeModel.isForum : routeModel.skeletonSubtype === "forum"
    const nextEntryCanSend = routeModel.entryCanSend
    if (
      !retainedDesktopParent
      || retainedDesktopParent.viewerId !== currentUser.id
      || retainedDesktopParent.serverId !== serverId
      || retainedDesktopParent.channelId !== channelId
      || retainedDesktopParent.isForum !== nextIsForum
      || retainedDesktopParent.channelName !== nextChannelName
      || retainedDesktopParent.entryCanSend !== nextEntryCanSend
    ) {
      setRetainedDesktopParent({
        viewerId: currentUser.id,
        serverId,
        channelId,
        channelName: nextChannelName,
        isForum: nextIsForum,
        entryCanSend: nextEntryCanSend,
      })
    }
  } else if (!preserveMountedParent && retainedDesktopParent !== null) {
    setRetainedDesktopParent(null)
  }
  const resolvingParent = split && routeModel.routeLifecycle !== "ready" && !preserveMountedParent &&
    (!parent || parentIdentity?.serverId !== serverId || parentIdentity.id !== parent.id || !parentIdentity.confirmed)
  const resolvingLayout = routeModel.routeLifecycle === "pending" && routeModel.skeletonSubtype === "unknown" && !routeModel.metadataError
  const channelRefCandidates = useMemo(() => server?.categories
    .flatMap((category) => category.channels)
    .map((channel) => toChannelRefCandidate(server, channel)) ?? [], [server])
  const splitRef = useLatestRef(split)
  const navigationRef = useLatestRef(navigation)
  const enterThread = useCallback((id: string) => {
    if (splitRef.current) navigationRef.current.push(channelHref(serverParam, id), { scroll: false })
    else navigationRef.current.push(channelHref(serverParam, id))
  }, [navigationRef, serverParam, splitRef])
  const navigateServerRoot = useCallback(() => {
    uiHandlers.goBackMobile(serverRootHref(serverParam))
  }, [serverParam, uiHandlers])
  const openProfile = useCallback<OpenProfile>((name, event, discriminator, userId) => {
    uiHandlers.openProfile?.(name, event, discriminator, userId)
  }, [uiHandlers])
  const targetHref = `${channelHref(serverParam, channelId)}${searchParams.size ? `?${searchParams}` : ""}`
  const parentRouteActive = useConversationActivity()
  const targetActivityActive = parentRouteActive && target.routeCommitted
  const parentActivityActive = preserveMountedParent ? true : targetActivityActive
  const shareServerMembers = Boolean(
    server && routeModel.routeLifecycle === "ready" && !resolvingParent
    && (target.routeCommitted || preserveMountedParent
      || (target.resume && routeModel.isForum && routeModel.routeHydrated)),
  )
  const [splitParentRetryNonce, setSplitParentRetryNonce] = useState(0)
  const handleSplitParentChunkRetry = useCallback(() => {
    resetLazyChannelSurfaces()
    setSplitParentRetryNonce((nonce) => nonce + 1)
  }, [])
  const splitParentChannel = split && parent ? parent : null
  const renderSplitParent = useCallback((parentChannel: NonNullable<typeof parent>) => (
    <CommunityChunkErrorBoundary
      resetKey={`${serverId}:${parentChannel.id}`}
      compact
      onRetry={handleSplitParentChunkRetry}
      onError={resetLazyChannelSurfaces}
    >
      <Suspense key={splitParentRetryNonce} fallback={null}>
        <LazyThreadSplitParentSurface
          key={JSON.stringify([currentUser.id, serverId, parentChannel.id])}
          serverId={serverId} serverParam={serverParam} server={server} channel={parentChannel}
          viewer={currentUser} onNavigateParent={navigateServerRoot}
          channelRefCandidates={channelRefCandidates} uiHandlers={uiHandlers}
          onOpenChild={enterThread} onOpenProfile={openProfile} onIdentity={onParentIdentity} />
      </Suspense>
    </CommunityChunkErrorBoundary>
  ), [channelRefCandidates, currentUser, enterThread, handleSplitParentChunkRetry, navigateServerRoot, onParentIdentity, openProfile, server, serverId, serverParam, splitParentRetryNonce, uiHandlers])
  const mountedParentPane = primaryInParent ? (
    <ChannelTargetPane key={JSON.stringify([currentUser.id, serverId, channelId])} {...target} breakpoint={breakpoint} navigationRef={navigationRef} split={false} layoutPending={false} resolvingParent={false} onOpenChild={enterThread} splitRole="primary" />
  ) : preserveMountedParent && parent && retainedDesktopParent ? (
    <ChannelTargetPane key={JSON.stringify([currentUser.id, serverId, parent.id])} {...target} breakpoint={breakpoint} navigationRef={navigationRef} channelId={parent.id} anchorSeq={null} split={split} layoutPending={layoutPending} resolvingParent={false} onOpenChild={enterThread} splitRole="parent" splitParentHint={parent} splitParentFallback={retainedDesktopParent} onParentIdentity={onParentIdentity} />
  ) : null
  const parentSlot = mountedParentPane ? (
    <ConversationActivityContext value={parentActivityActive}>{mountedParentPane}</ConversationActivityContext>
  ) : splitParentChannel ? (
    <ConversationActivityContext value={targetActivityActive}><DeferredSplitParentMount parent={splitParentChannel} renderParent={renderSplitParent} /></ConversationActivityContext>
  ) : null
  const threadSlot = primaryInParent ? null : (
    <ConversationActivityContext value={targetActivityActive}>
      <ChannelTargetPane key={JSON.stringify([currentUser.id, serverId, channelId])} {...target} breakpoint={breakpoint} navigationRef={navigationRef} split={split} layoutPending={layoutPending} resolvingParent={resolvingParent} onOpenChild={enterThread} splitRole="thread" />
    </ConversationActivityContext>
  )
  return <div data-community-target-href={targetHref} className="flex min-h-0 min-w-0 flex-1 flex-col max-sm:fixed max-sm:inset-0 max-sm:z-20 max-sm:bg-background">
    <ServerMemberProvider serverId={serverId} currentUserId={currentUser.id} enabled={shareServerMembers}>
      <ThreadSplitView
        modeMarkerRef={modeMarkerRef}
        allowSplit={breakpoint !== "mobile"}
        split={split} layoutPending={layoutPending} resolvingParent={resolvingLayout || resolvingParent} conversationSubtype={isThread ? "thread" : routeModel.skeletonSubtype}
        revealScopeKey={parent?.id ?? channelId}
        parentReadPaused={parentReadPaused} onResumeParentRead={resumeParentRead}
        parent={parentSlot}
        thread={threadSlot} />
    </ServerMemberProvider>
  </div>
}

function DeferredSplitParentMount<TParent>({
  parent,
  renderParent,
}: {
  parent: TParent
  renderParent: (parent: TParent) => ReactNode
}) {
  // Defer mounting the background parent pane to a concurrent transition on
  // initial mount so opening a thread paints the foreground thread on frame 1
  // instead of mounting two full conversation trees inside one click frame.
  const ready = useDeferredValue(true, false)
  return ready ? renderParent(parent) : null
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
  split: boolean
  layoutPending: boolean
  resolvingParent: boolean
  onOpenChild: (id: string) => void
  splitRole?: "primary" | "parent" | "thread"
  splitParentHint?: NavigationChannel
  splitParentFallback?: RetainedDesktopParent
  onParentIdentity?: (parentId: string, confirmed: boolean) => void
}

const ChannelTargetPane = memo(function ChannelTargetPane({ serverId, serverParam, channelId, searchParams, routeCommitted,
  routeModel, anchorSeq, silentAnchorRestore = false, currentUser, breakpoint, navigationRef, split, layoutPending, resolvingParent, onOpenChild,
  splitRole = "thread", splitParentHint, splitParentFallback, onParentIdentity }: ChannelTargetPaneProps) {
  const isSplitParent = splitRole === "parent"
  const active = useConversationActivity()
  const presented = useConversationPresentation()
  const currentAnchorSeq = isSplitParent ? null : anchorSeq
  const currentSilentRestore = isSplitParent ? false : silentAnchorRestore
  const uiHandlers = useUiHandlers()
  const currentChannelId = useCurrentChannelId()
  const [splitStatus, setSplitStatus] = useState<SplitParentChannelStatus | null>(null)
  const splitRetryRef = useRef<(() => Promise<void> | void) | null>(null)
  const handleSplitStatus = useCallback((next: SplitParentChannelStatus | null) => {
    setSplitStatus((current) => {
      if (current === next) return current
      if (
        current
        && next
        && current.canRead === next.canRead
        && current.canSend === next.canSend
        && current.identityKnown === next.identityKnown
        && current.status === next.status
        && current.retrying === next.retrying
        && current.hasCanonical === next.hasCanonical
        && current.canonicalName === next.canonicalName
        && current.channelName === next.channelName
        && current.isForum === next.isForum
      ) {
        return current
      }
      return next
    })
  }, [])
  const activeSplitStatus = isSplitParent ? splitStatus : null
  const splitParentCanRead = activeSplitStatus ? activeSplitStatus.canRead : true
  const currentServer = routeModel.server
  const channelInServer = useMemo<NavigationChannel | null>(() => {
    if (!isSplitParent) return routeModel.channel
    if (splitParentHint) {
      const resolvedName = activeSplitStatus?.channelName ?? splitParentHint.name
      return resolvedName === splitParentHint.name
        ? splitParentHint
        : { ...splitParentHint, name: resolvedName }
    }
    if (!splitParentFallback) return null
    return {
      id: splitParentFallback.channelId,
      name: activeSplitStatus?.channelName ?? splitParentFallback.channelName,
      type: (activeSplitStatus?.isForum ?? splitParentFallback.isForum) ? "forum" : "text",
      active: false,
      unread: false,
    }
  }, [
    activeSplitStatus?.channelName,
    activeSplitStatus?.isForum,
    isSplitParent,
    routeModel.channel,
    splitParentFallback,
    splitParentHint,
  ])
  const currentChannelMeta = isSplitParent ? null : routeModel.currentChannelMeta
  const isForum = isSplitParent
    ? (activeSplitStatus?.isForum ?? Boolean(splitParentFallback?.isForum))
    : routeModel.isForum
  const [forumRetryNonce, setForumRetryNonce] = useState(0)
  const handleForumChunkRetry = useCallback(() => {
    resetLazyChannelSurfaces()
    setForumRetryNonce((nonce) => nonce + 1)
  }, [])
  const isChildChannel = isSplitParent ? false : routeModel.isChild
  const isForumPostChild = isSplitParent ? false : routeModel.isForumPostChild
  const isNotifyUnit = isSplitParent ? false : routeModel.isNotifyUnit
  const effectiveSharedResource = isSplitParent ? null : routeModel.sharedResource
  const titleIdentity = useRouteChannelProjection(channelId)
  const forumTitleAuthorized = !isSplitParent && presented && isForumPostChild && !resolvingParent && routeModel.routeHydrated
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
  const forumPostOpener = useForumOpenerHint(
    serverId,
    currentChannelMeta?.parentMessageId,
    forumTitleEnabled,
  )
  const resolvedForumOpenerContent = forumPostOpener.data?.content
    ?? (typeof cachedForumOpener?.content === "string" ? cachedForumOpener.content : null)
  const channelTitleState: MessageHeaderTitleState = (() => {
    if (isSplitParent && activeSplitStatus) {
      return !activeSplitStatus.hasCanonical
        ? "pending"
        : activeSplitStatus.canonicalName === null
          ? "unavailable"
          : "ready"
    }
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
    channelInServer,
    currentChannelMeta,
    isChildChannel,
    isNotifyUnit,
    currentUser,
    accessAllowed: isSplitParent
      ? active && splitParentCanRead
      : presented && !resolvingParent && routeCommitted && routeModel.routeLifecycle === "ready",
    routeActive: active,
    roleDisplayAllowed: isSplitParent
      ? splitParentCanRead
      : !resolvingParent && routeModel.routeLifecycle === "ready" && routeModel.routeHydrated,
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
    entryCanSend: isSplitParent
      ? (activeSplitStatus?.canSend ?? splitParentFallback?.entryCanSend)
      : routeModel.entryCanSend,
    enabled: isSplitParent
      ? active && splitParentCanRead
      : presented && !resolvingParent && routeModel.routeLifecycle === "ready",
    onSetBotDefaultPermission: isChildChannel ? undefined : handleSetBotDefaultPermission,
    botDefaultPermissionPending: Boolean(renameChannel.isPending),
  })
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

  // `/`-autocomplete candidates for both Composer call sites below — single
  // server, so no directory hook needed here (see `me/[dmId]/page.tsx` for
  // the cross-server DM case).
  const channelRefCandidates = useMemo(() => {
    if (!currentServer) return []
    return currentServer.categories
      .flatMap((category) => category.channels)
      .map((channel) => toChannelRefCandidate(currentServer, channel))
  }, [currentServer])
  const notifs = useNotificationSettings(false)
  const channelNotif = notifs.channel
  const channelInheritedNotif = resolveChannelInheritedNotification({ userServerLevel: notifs.server?.[serverId], channelDefaultLevel: channelInServer?.defaultNotificationLevel ?? titleIdentity?.defaultNotificationLevel ?? null, serverDefaultLevel: currentServer?.defaultNotificationLevel ?? null })
  const threadInheritedNotif = resolveChannelInheritedNotification({ userParentLevel: currentChannelMeta?.parentChannelId ? channelNotif[currentChannelMeta.parentChannelId] : undefined, userServerLevel: notifs.server?.[serverId], parentDefaultLevel: routeModel.parent?.defaultNotificationLevel ?? null, serverDefaultLevel: currentServer?.defaultNotificationLevel ?? null })
  const { mutate: setChannelNotif } = useSetChannelNotif()

  const navigateServerRoot = useCallback(() => {
    uiHandlers.goBackMobile(serverRootHref(serverParam))
  }, [serverParam, uiHandlers])
  const navigateParent = useCallback(() => {
    const parentChannelId = currentChannelMeta?.parentChannelId
    if (!parentChannelId) return
    uiHandlers.goBackMobile(channelHref(serverParam, parentChannelId))
  }, [currentChannelMeta?.parentChannelId, serverParam, uiHandlers])
  const setNotificationLevel = useCallback((level: ChannelNotifLevel) => {
    setChannelNotif({ channelId, level }, {
      onError: (error) => toastApiError(error, "Failed to update notification level"),
    })
  }, [channelId, setChannelNotif])

  const openThreadFullscreen = useCallback(() => {
    uiHandlers.cancelPendingNavigation?.()
    const params = new URLSearchParams(searchParams.toString())
    params.set(THREAD_VIEW_PARAM, "full")
    navigationRef.current.push(`${channelHref(serverParam, channelId)}?${params.toString()}`, { scroll: false })
  }, [channelId, navigationRef, searchParams, serverParam, uiHandlers])

  const openProfile = useCallback<OpenProfile>((name, e, discriminator, userId) => {
    uiHandlers.openProfile?.(name, e, discriminator, userId)
  }, [uiHandlers])

  const channelSurfaceReady =
    routeModel.routeLifecycle === "ready" &&
    routeModel.routeHydrated
  const channelHydrated = !resolvingParent && channelSurfaceReady
  const clientReady = !isSplitParent && active && routeCommitted && channelHydrated && routeModel.windowReady && currentChannelId === channelId
  useNativeSystemNotificationConversationDismissal(
    currentUser.id,
    {
      kind: "server",
      serverId,
      channelId,
    },
    isSplitParent ? active && splitParentCanRead : clientReady,
    ...(isSplitParent ? [{ embedded: true }] : []),
  )
  // Route memory is an access-bearing navigation decision. Structural hints
  // can choose the skeleton, but only live data plus the current access gate
  // may commit the destination for a later cold entry.
  useEffect(() => {
    if (!clientReady) return
    commitCommunityChannelRoute(currentUser.id, serverId, channelId)
  }, [clientReady, channelId, currentUser.id, serverId])
  const subtype = resolveConversationSubtype({
    routeLifecycle: routeModel.routeLifecycle,
    accessAllowed: routeModel.routeHydrated,
    isChild: isChildChannel,
    isForum,
    structuralHint: routeModel.skeletonSubtype,
  })
  const content = (() => {
    if (isSplitParent) {
      if (!splitParentCanRead && activeSplitStatus?.status === "retryable-error") {
        return <ConversationResolutionErrorFrame
          retrying={activeSplitStatus.retrying}
          onRetry={() => { void splitRetryRef.current?.() }}
        />
      }
      const splitSubtype = isForum ? "forum" : "text"
      return (
        <PendingSkeletonHost
          scopeKey={`${splitSubtype}:${serverId}:${channelId}`}
          hydrated={splitParentCanRead}
          contentReady={splitParentCanRead}
          pendingFallback={<ConversationResolutionPendingFrame subtype={splitSubtype} embedded />}
        >
          {({ suppressSuspenseFallback, settleOnError, wrapHydrated }) => (
            isForum ? (
              <CommunityChunkErrorBoundary
                resetKey={`${serverId}:${channelId}:split-forum`}
                compact
                onRetry={handleForumChunkRetry}
                onError={() => {
                  resetLazyChannelSurfaces()
                  settleOnError()
                }}
              >
                <Suspense key={forumRetryNonce} fallback={suppressSuspenseFallback ? null : <ForumSurfaceFallback />}>
                  {wrapHydrated(
                    <LazyForumChannelSurface
                      serverId={serverId}
                      channelId={channelId}
                      channelName={channelName}
                      channelTitleState={channelTitleState}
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
                      memberPanelProps={resolvedMemberPanelProps}
                      manageMembersDialog={manageMembersDialog}
                      onOpenPost={onOpenChild}
                      onOpenProfile={openProfile}
                    />,
                  )}
                </Suspense>
              </CommunityChunkErrorBoundary>
            ) : wrapHydrated(
              <TextChannelSurface
                channelId={channelId}
                serverId={serverId}
                serverParam={serverParam}
                channelName={channelName}
                channelTitleState={channelTitleState}
                viewer={currentUser}
                canManagePins={canManageServer(myRole)}
                anchorSeq={null}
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
                memberPanelProps={resolvedMemberPanelProps}
                manageMembersDialog={manageMembersDialog}
                uiHandlers={uiHandlers}
                onOpenThread={onOpenChild}
                onOpenProfile={openProfile}
                resolveUserName={resolveUserName}
                breakpoint={breakpoint}
                secondary
              />,
            )
          )}
        </PendingSkeletonHost>
      )
    }
    if (routeModel.metadataError) {
      return <ConversationResolutionErrorFrame
        retrying={routeModel.retryingMetadata}
        onRetry={() => { void routeModel.retryMetadata() }}
      />
    }
    if (subtype === "unknown") {
      return <ConversationResolutionPendingFrame />
    }
    if (subtype === "thread") {
      return (
        <PendingSkeletonHost
          scopeKey={`thread:${serverId}:${channelId}`}
          hydrated={channelHydrated}
          contentReady={routeModel.windowReady}
          pendingFallback={
            <ConversationResolutionPendingFrame
              subtype="thread"
              embedded
              compactActions={split}
              layoutPending={layoutPending}
            />
          }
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
              anchorSeq={currentAnchorSeq}
              silentAnchorRestore={currentSilentRestore}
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
              memberPanelProps={resolvedMemberPanelProps}
              manageMembersDialog={manageMembersDialog}
              uiHandlers={uiHandlers}
              onOpenChild={onOpenChild}
              onOpenProfile={openProfile}
              resolveUserName={resolveUserName}
              embedded
              layoutPending={layoutPending}
              splitActions={split || layoutPending ? {
                onFullscreen: openThreadFullscreen,
                onClose: navigateParent,
              } : undefined}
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
            <CommunityChunkErrorBoundary
              resetKey={`${serverId}:${channelId}:forum`}
              onRetry={handleForumChunkRetry}
              onError={() => {
                resetLazyChannelSurfaces()
                settleOnError()
              }}
            >
              <Suspense key={forumRetryNonce} fallback={suppressSuspenseFallback ? null : <ForumSurfaceFallback />}>
                {wrapHydrated(
                  <LazyForumChannelSurface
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
                    memberPanelProps={resolvedMemberPanelProps}
                    manageMembersDialog={manageMembersDialog}
                    onOpenPost={onOpenChild}
                    onOpenProfile={openProfile}
                  />,
                )}
              </Suspense>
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
            anchorSeq={currentAnchorSeq}
            silentAnchorRestore={currentSilentRestore}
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
            memberPanelProps={resolvedMemberPanelProps}
            manageMembersDialog={manageMembersDialog}
            uiHandlers={uiHandlers}
            onOpenThread={onOpenChild}
            onOpenProfile={openProfile}
            resolveUserName={resolveUserName}
            breakpoint={breakpoint}
          />,
        )}
      </PendingSkeletonHost>
    )
  })()
  return (
    <>
      {isSplitParent && (
        <SplitParentChannelGuard
          active={active}
          serverId={serverId}
          channelId={channelId}
          onIdentity={onParentIdentity}
          onStatus={handleSplitStatus}
          retryRef={splitRetryRef}
        />
      )}
      <ConversationResourceProvider value={effectiveSharedResource}>
        {content}
      </ConversationResourceProvider>
    </>
  )
}, (prev, next) => prev.splitRole === "parent" && next.splitRole === "parent"
  && prev.serverId === next.serverId && prev.serverParam === next.serverParam && prev.channelId === next.channelId
  && prev.currentUser.id === next.currentUser.id && prev.currentUser.name === next.currentUser.name
  && prev.currentUser.discriminator === next.currentUser.discriminator && prev.currentUser.avatar === next.currentUser.avatar
  && prev.breakpoint === next.breakpoint && prev.navigationRef === next.navigationRef
  && prev.split === next.split && prev.layoutPending === next.layoutPending
  && prev.onOpenChild === next.onOpenChild && sameSplitParentHint(prev.splitParentHint, next.splitParentHint)
  && prev.splitParentFallback === next.splitParentFallback && prev.onParentIdentity === next.onParentIdentity
  && prev.routeModel.server === next.routeModel.server)

function sameSplitParentHint(prev: NavigationChannel | undefined, next: NavigationChannel | undefined): boolean {
  if (prev === next) return true
  if (!prev || !next) return false
  return prev.id === next.id && prev.name === next.name && prev.type === next.type && prev.creatorId === next.creatorId
    && prev.postingPolicy === next.postingPolicy && prev.botDefaultPermission === next.botDefaultPermission
    && prev.defaultNotificationLevel === next.defaultNotificationLevel
}
