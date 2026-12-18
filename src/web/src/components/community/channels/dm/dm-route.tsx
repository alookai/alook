"use client"

import { useCallback, useContext, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { notifLevelDisplay, USE_SERVER_DEFAULT, type NotifLevel } from "@alook/shared"
import type { ChannelNotifLevel } from "../channel-header"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { DmView } from "./dm-view"
import { DmRouteErrorFrame } from "./dm-route-error-frame"
import { DmLoadingFrame } from "./dm-loading-frame"
import { PendingSkeletonHost } from "../conversation-resolution-pending-frame"
import { ThreadChannelSurface } from "../thread-channel-surface"
import { ThreadSplitView } from "../thread-split-view"
import { MobilePage } from "@/components/community/shell/mobile-page"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { useBreakpoint } from "@/hooks/use-mobile"
import { ConversationActivityContext, ConversationPresentationContext } from "@/contexts/view-activity"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { ConversationResourceProvider } from "@/hooks/community/conversation-resource-context"
import { useChannelMemberViewModel } from "@/components/community/members/channel-member-view-model"
import { useGroupDmThreadRouteLifecycle } from "@/hooks/community/use-group-dm-thread-route"
import { useNotificationSettings } from "@/hooks/community/use-notification-settings"
import { useSetChannelNotif } from "@/hooks/community/mutations"
import { useThreadSplitMode } from "@/hooks/community/use-thread-split-mode"
import { useChannelPresence } from "@/hooks/community/use-server-panels"
import { consumeVoluntaryGroupDmExit } from "@/hooks/community/use-group-dm-mutations"
import { useDmProjection, useRouteChannelProjection } from "@/lib/community-db/projections"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { useUiHandlers } from "@/stores/community"
import { toastApiError } from "@/lib/api/client"
import { dmHref } from "@/lib/community/navigation/community-route"
import { parsePositiveSeqParam } from "@/lib/community/messages/messages"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { clearLastMeLocation, getLastMeLeaf, ME_ROOT } from "@/lib/community/navigation/last-me-location"
import {
  COMMUNITY_COLD_ENTRY_FALLBACK,
  consumeCommunityColdEntryFailure,
} from "@/lib/community/navigation/last-community-route"

const THREAD_VIEW_PARAM = "threadView"

function DeferredGroupDmParent({
  parentId,
  onOpenThread,
}: {
  parentId: string
  onOpenThread: (threadId: string) => void
}) {
  const ready = useDeferredValue(true, false)
  return ready ? <DmView dmId={parentId} embedded routeCommitted onOpenThread={onOpenThread} /> : null
}

function GroupDmThreadPane({
  threadId,
  parentGroupDmId,
  targetHref,
  routeCommitted,
  channelName,
  parentMessageId,
  creatorId,
  splitActions,
  layoutPending,
  onNavigateParent,
  onOpenThread,
}: {
  threadId: string
  parentGroupDmId: string
  targetHref?: string
  routeCommitted: boolean
  channelName: string
  parentMessageId: string | null
  creatorId: string | null
  splitActions?: { onFullscreen: () => void; onClose: () => void }
  layoutPending?: boolean
  onNavigateParent: () => void
  onOpenThread: (childId: string) => void
}) {
  const currentUser = useCurrentUser()
  const uiHandlers = useUiHandlers()
  const notifications = useNotificationSettings(false)
  const setNotification = useSetChannelNotif()
  const routeChannel = useRouteChannelProjection(threadId)
  const { anchorSeq } = useGroupDmThreadRouteLifecycle({
    threadId,
    viewerId: currentUser.id,
    targetHref,
    routeCommitted,
    routeReady: true,
  })
  useChannelPresence(parentGroupDmId, true)

  const resolvedName = routeChannel?.name ?? channelName
  const resolvedParentMessageId = routeChannel?.parentMessageId ?? parentMessageId
  const resolvedCreatorId = routeChannel?.creatorId ?? creatorId
  const channelMeta = useMemo(() => ({
    parentChannelId: parentGroupDmId,
    creatorId: resolvedCreatorId,
    name: resolvedName,
  }), [parentGroupDmId, resolvedCreatorId, resolvedName])

  const memberView = useChannelMemberViewModel({
    serverId: null,
    channelId: threadId,
    channelName: resolvedName,
    currentServer: null,
    channelInServer: null,
    currentChannelMeta: channelMeta,
    isChildChannel: true,
    isNotifyUnit: true,
    currentUser,
    accessAllowed: true,
    routeActive: routeCommitted,
    roleDisplayAllowed: true,
  })

  const openProfile = useCallback<OpenProfile>((name, event, discriminator, userId) => {
    uiHandlers.openProfile?.(name, event, discriminator, userId)
  }, [uiHandlers])

  const parentNotifLevel = (notifications.channel[parentGroupDmId] ?? notifLevelDisplay("all")) as NotifLevel
  const notifLevel = (notifications.channel[threadId] ?? USE_SERVER_DEFAULT) as ChannelNotifLevel
  const handleSetNotifLevel = useCallback((level: ChannelNotifLevel) => {
    setNotification.mutate({ channelId: threadId, level }, {
      onError: (error) => toastApiError(error, "Failed to update notification level"),
    })
  }, [setNotification, threadId])

  return (
    <ThreadChannelSurface
      channelId={threadId}
      serverId={null}
      serverParam={null}
      channelName={resolvedName}
      viewer={currentUser}
      canManagePins={false}
      anchorSeq={anchorSeq}
      parentChannelId={parentGroupDmId}
      parentMessageId={resolvedParentMessageId}
      parentIsForum={false}
      canRenameThread={Boolean(resolvedCreatorId && resolvedCreatorId === currentUser.id)}
      onNavigateParent={onNavigateParent}
      isPrivate={false}
      canShowLeaveChannel={memberView.canShowLeaveChannel}
      onLeaveChannel={memberView.onLeaveChannel}
      notificationLevel={notifLevel}
      inheritedNotificationLevel={parentNotifLevel}
      onSetNotificationLevel={handleSetNotifLevel}
      composerMembers={memberView.composerMembers}
      composerMentionCandidates={memberView.composerMentionCandidates}
      channelRefCandidates={[]}
      memberPanelProps={memberView.memberPanelProps}
      manageMembersDialog={memberView.manageMembersDialog}
      uiHandlers={uiHandlers}
      onOpenChild={onOpenThread}
      onOpenProfile={openProfile}
      resolveUserName={memberView.resolveUserName}
      splitActions={splitActions}
      layoutPending={layoutPending}
    />
  )
}

export function DmRoute({
  dmId,
  targetHref,
  routeCommitted = true,
}: {
  dmId: string
  targetHref?: string
  routeCommitted?: boolean
}) {
  const runtime = useCommunityRuntime()
  const router = useRouter()
  const currentUser = useCurrentUser()
  const routeFrame = useContext(CommunityRouteContext)
  const fallbackBreakpoint = useBreakpoint()
  const breakpoint = routeFrame?.breakpoint ?? fallbackBreakpoint
  const navigation = routeFrame?.navigation ?? null
  const search = targetHref !== undefined
    ? (targetHref.split("?")[1] ?? "")
    : (typeof window !== "undefined" && window.location.pathname === dmHref(dmId) ? window.location.search.slice(1) : "")
  const routeAnchorSeq = parsePositiveSeqParam(new URLSearchParams(search).get("seq")) ?? null
  const [capturedAnchor, setCapturedAnchor] = useState({ dmId, anchorSeq: routeAnchorSeq })
  let anchorSeq = routeAnchorSeq ?? capturedAnchor.anchorSeq
  if (capturedAnchor.dmId !== dmId) {
    setCapturedAnchor({ dmId, anchorSeq: routeAnchorSeq })
    anchorSeq = routeAnchorSeq
  } else if (routeAnchorSeq !== null && capturedAnchor.anchorSeq !== routeAnchorSeq) {
    setCapturedAnchor({ dmId, anchorSeq: routeAnchorSeq })
    anchorSeq = routeAnchorSeq
  } else if (routeAnchorSeq === null && !routeCommitted && capturedAnchor.anchorSeq !== null) {
    setCapturedAnchor({ dmId, anchorSeq: null })
    anchorSeq = null
  }
  const verification = useChannelMetadata(null, dmId, anchorSeq != null ? { anchorSeq } : undefined)
  const routeChannel = useRouteChannelProjection(dmId)
  const knownDmRow = useDmProjection()?.find(dm => dm.id === dmId)
  const knownDm = Boolean(knownDmRow)
  const isGroupDm = routeChannel?.type === "group_dm"
    || verification.data?.type === "group_dm"
    || knownDmRow?.kind === "group_dm"
  const parentGroupDmId = (routeChannel?.type === "thread" && routeChannel.serverId === null ? routeChannel.parentChannelId : null)
    ?? (verification.data?.type === "thread" && verification.data.serverId === null ? verification.data.parentChannelId : null)
  const isGroupDmThread = Boolean(parentGroupDmId)
  const wasGroupScopedIdRef = useRef<string | null>(null)
  const blocked = verification.denialCode === "blocked"
  const exitedTarget = useRef<string | null>(null)

  const forceFullscreen = new URLSearchParams(search).get(THREAD_VIEW_PARAM) === "full"
  const { modeMarkerRef, mode } = useThreadSplitMode({
    breakpoint,
    enabled: isGroupDmThread,
    forceFullscreen,
  })
  const split = isGroupDmThread && mode === "split"
  const layoutPending = isGroupDmThread && mode === "pending"

  useEffect(() => {
    if (isGroupDm || isGroupDmThread) wasGroupScopedIdRef.current = dmId
    if (!routeCommitted || blocked || verification.status !== "denied" || verification.identityKnown || knownDm) return
    const target = JSON.stringify([currentUser.id, dmId])
    if (exitedTarget.current === target) return
    exitedTarget.current = target
    if (wasGroupScopedIdRef.current === dmId && !consumeVoluntaryGroupDmExit(dmId)) {
      toast("You no longer have access to this group chat.")
    }
    const href = dmHref(dmId)
    const destination = consumeCommunityColdEntryFailure(currentUser.id, href)
      ? COMMUNITY_COLD_ENTRY_FALLBACK
      : ME_ROOT
    if (getLastMeLeaf() === dmId) clearLastMeLocation()
    runtime.ui.get().uiHandlers.cancelPendingNavigation?.()
    router.replace(destination)
  }, [currentUser.id, dmId, isGroupDm, isGroupDmThread, routeCommitted, router, runtime, verification.status, verification.identityKnown, knownDm, blocked])

  const enterThread = useCallback((threadId: string) => {
    const push = navigation?.push ?? router.push
    if (split) push(dmHref(threadId), { scroll: false })
    else push(dmHref(threadId))
  }, [navigation, router, split])

  const navigateParent = useCallback(() => {
    if (!parentGroupDmId) return
    runtime.ui.get().uiHandlers.cancelPendingNavigation?.()
    const push = navigation?.push ?? router.push
    push(dmHref(parentGroupDmId))
  }, [navigation, parentGroupDmId, router, runtime])

  const openFullscreen = useCallback(() => {
    const base = targetHref ?? dmHref(dmId)
    const [path, rawQuery] = base.split("?")
    const params = new URLSearchParams(rawQuery ?? "")
    params.set(THREAD_VIEW_PARAM, "full")
    const replace = navigation?.replace ?? router.replace
    replace(`${path}?${params.toString()}`)
  }, [dmId, navigation, router, targetHref])

  const wrapMobilePage = (content: ReactNode, parentPath = ME_ROOT) => (
    routeFrame ? <MobilePage active parentPath={parentPath}>{content}</MobilePage> : content
  )

  if (!blocked && verification.status === "retryable-error" && !verification.identityKnown && !knownDm) {
    return wrapMobilePage(
      <DmRouteErrorFrame onRetry={verification.retry} retrying={verification.retrying} reserveBackSlot />,
    )
  }
  const dmReady = blocked || verification.identityKnown || knownDm || verification.status === "readable"

  if (dmReady && isGroupDmThread && parentGroupDmId) {
    const threadName = routeChannel?.name ?? verification.data?.name ?? "Thread"
    const parentMessageId = routeChannel?.parentMessageId ?? verification.data?.parentMessageId ?? null
    const creatorId = routeChannel?.creatorId ?? verification.data?.creatorId ?? null
    const threadPane = (
      <GroupDmThreadPane
        key={JSON.stringify([currentUser.id, dmId])}
        threadId={dmId}
        parentGroupDmId={parentGroupDmId}
        targetHref={targetHref}
        routeCommitted={routeCommitted}
        channelName={threadName}
        parentMessageId={parentMessageId}
        creatorId={creatorId}
        splitActions={split ? { onFullscreen: openFullscreen, onClose: navigateParent } : undefined}
        layoutPending={layoutPending}
        onNavigateParent={navigateParent}
        onOpenThread={enterThread}
      />
    )
    const showMobileBackdrop = Boolean(routeFrame && breakpoint === "mobile")
    return (
      <>
        {showMobileBackdrop && (
          <ConversationActivityContext key="group-dm-parent-backdrop" value={false}>
            <ConversationPresentationContext value={false}>
              <MobilePage active={false} backgroundVisible parentPath={ME_ROOT}>
                <DmView dmId={parentGroupDmId} routeCommitted embedded onOpenThread={enterThread} onExitGroupDm={() => router.replace(ME_ROOT)} />
              </MobilePage>
            </ConversationPresentationContext>
          </ConversationActivityContext>
        )}
        <ConversationActivityContext key="group-dm-thread" value={routeCommitted}>
          <ConversationPresentationContext value>
            {wrapMobilePage(
              <div data-community-target-href={targetHref ?? dmHref(dmId)} className="flex min-h-0 min-w-0 flex-1 flex-col">
                <ThreadSplitView
                  modeMarkerRef={breakpoint === "desktop" ? modeMarkerRef : undefined}
                  allowSplit={breakpoint !== "mobile"}
                  split={split}
                  layoutPending={layoutPending}
                  resolvingParent={false}
                  conversationSubtype="thread"
                  revealScopeKey={parentGroupDmId}
                  parent={split ? <DeferredGroupDmParent parentId={parentGroupDmId} onOpenThread={enterThread} /> : null}
                  thread={threadPane}
                />
              </div>,
              dmHref(parentGroupDmId),
            )}
          </ConversationPresentationContext>
        </ConversationActivityContext>
      </>
    )
  }

  return wrapMobilePage(
    <PendingSkeletonHost
      scopeKey={`${currentUser.id}/${dmId}`}
      hydrated={dmReady}
      pendingFallback={<DmLoadingFrame reserveBackSlot />}
    >
      {({ wrapHydrated }) => wrapHydrated(
        <ConversationResourceProvider value={verification.sharedResource}>
          <DmView
            key={`${currentUser.id}/${dmId}`}
            dmId={dmId}
            routeCommitted={routeCommitted}
            onOpenThread={enterThread}
            onExitGroupDm={() => router.replace(ME_ROOT)}
          />
        </ConversationResourceProvider>,
      )}
    </PendingSkeletonHost>,
  )
}
