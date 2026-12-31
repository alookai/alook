"use client"

import * as m from "#paraglide/messages"
import { home_demo_thread_title } from "#paraglide/messages/home_demo_thread_title"
import {
  useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode,
} from "react"
import { toast } from "sonner"
import { notifLevelDisplay, USE_SERVER_DEFAULT, type NotifLevel } from "@alook/shared"
import type { ChannelNotifLevel } from "../channel-header"
import { startThreadOpenTimer } from "@/lib/community/navigation/channel-switch-telemetry"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { DmView } from "./dm-view"
import { DmRouteErrorFrame } from "./dm-route-error-frame"
import { DmLoadingFrame } from "./dm-loading-frame"
import { PendingSkeletonHost } from "../conversation-resolution-pending-frame"
import { ThreadChannelSurface } from "../thread-channel-surface"
import { MobilePage } from "@/components/community/shell/mobile-page"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { useDesktopSlotId, useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { useBreakpoint } from "@/hooks/use-mobile"
import { ConversationActivityContext, ConversationPresentationContext } from "@/contexts/view-activity"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { useDms } from "@/hooks/community/use-dms"
import { useCrossServerChannelRefCandidates } from "@/hooks/community/use-channel-ref-directory"
import { ConversationResourceProvider } from "@/hooks/community/conversation-resource-context"
import { useChannelMemberViewModel } from "@/components/community/members/channel-member-view-model"
import { useGroupDmThreadRouteLifecycle } from "@/hooks/community/use-group-dm-thread-route"
import { useNotificationSettings } from "@/hooks/community/use-notification-settings"
import { useSetChannelNotif } from "@/hooks/community/mutations"
import { useChannelPresence } from "@/hooks/community/use-server-panels"
import { consumeVoluntaryGroupDmExit } from "@/hooks/community/use-group-dm-mutations"
import { closeDesktopSlotTab, resolveSidechatDisplayTitle } from "@/lib/community/channels/dm-cache"
import {
  useCanonicalCommunityProfile, useChannelRosterRows, useDmProjection, useRouteChannelProjection,
} from "@/lib/community-db/projections"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import type { DM } from "@/lib/community/models/people"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { useUiHandlers } from "@/stores/community"
import { toastApiError } from "@/lib/api/client"
import { dmHref } from "@/lib/community/navigation/community-route"
import { resolveMobileThreadBackTarget } from "@/lib/community/navigation/mobile-return-stack"
import { parsePositiveSeqParam } from "@/lib/community/messages/messages"
import { tid } from "@/lib/community/testids"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { clearLastMeLocation, getLastMeLeaf, ME_ROOT } from "@/lib/community/navigation/last-me-location"
import {
  COMMUNITY_COLD_ENTRY_FALLBACK,
  consumeCommunityColdEntryFailure,
} from "@/lib/community/navigation/last-community-route"

function GroupDmThreadPane({
  threadId,
  parentGroupDmId,
  sidechatParentDm,
  targetHref,
  routeCommitted,
  channelName,
  parentMessageId,
  creatorId,
  onNavigateParent,
  onOpenThread,
}: {
  threadId: string
  parentGroupDmId: string
  sidechatParentDm?: DM | null
  targetHref?: string
  routeCommitted: boolean
  channelName: string
  parentMessageId: string | null
  creatorId: string | null
  onNavigateParent: () => void
  onOpenThread: (childId: string) => void
}) {
  const isDmSidechat = sidechatParentDm !== undefined
  const currentUser = useCurrentUser()
  const uiHandlers = useUiHandlers()
  const notifications = useNotificationSettings(false)
  const setNotification = useSetChannelNotif()
  const routeChannel = useRouteChannelProjection(threadId)
  const needsColdPeer = isDmSidechat && !sidechatParentDm
  const { dms: coldDms } = useDms(needsColdPeer, needsColdPeer)
  const resolvedParentDm = sidechatParentDm ?? (needsColdPeer ? coldDms.find((dm) => dm.id === parentGroupDmId) : undefined)
  const parentAccess = useChannelRosterRows(needsColdPeer && !resolvedParentDm ? parentGroupDmId : "", "access")
  const threadAccess = useChannelRosterRows(needsColdPeer && !resolvedParentDm ? threadId : "", "access")
  const rosterPeerId = !isDmSidechat ? null
    : (resolvedParentDm?.userId ?? [...parentAccess, ...threadAccess].find((r) => r.userId !== currentUser.id)?.userId ?? null)
  const peerProfile = useCanonicalCommunityProfile(rosterPeerId)
  const sidechatPeer = useMemo(() => {
    if (!isDmSidechat || !rosterPeerId) return null
    const p = readCommunityProfile(peerProfile, rosterPeerId)
    return {
      userId: rosterPeerId,
      name: peerProfile?.name ?? resolvedParentDm?.name ?? p.name,
      avatar: peerProfile?.avatar ?? resolvedParentDm?.avatar ?? p.avatar,
      presence: peerProfile?.presence ?? resolvedParentDm?.status ?? p.presence,
    }
  }, [isDmSidechat, peerProfile, resolvedParentDm, rosterPeerId])
  const { anchorSeq } = useGroupDmThreadRouteLifecycle({
    threadId,
    viewerId: currentUser.id,
    targetHref,
    routeCommitted,
    routeReady: true,
  })
  useChannelPresence(parentGroupDmId, true)

  const runtime = useCommunityRuntime()
  const readLiveClonePurpose = () => {
    if (!isDmSidechat) return null
    const byId = runtime.ws.get().botRuntimeById
    if (rosterPeerId) {
      return byId.get(rosterPeerId)?.clones.find((c) => c.id === threadId)?.purpose ?? null
    }
    for (const entry of byId.values()) {
      const match = entry.clones.find((c) => c.id === threadId)
      if (match) return match.purpose
    }
    return null
  }
  const liveClonePurpose = useSyncExternalStore(
    useCallback(
      (onStoreChange) => {
        if (!isDmSidechat) return () => {}
        const sub = runtime.ws.subscribe(onStoreChange)
        return () => sub.unsubscribe()
      },
      [isDmSidechat, runtime.ws],
    ),
    readLiveClonePurpose,
    readLiveClonePurpose,
  )

  const rawName = routeChannel?.name ?? channelName
  const resolvedName = isDmSidechat ? resolveSidechatDisplayTitle(rawName, liveClonePurpose) : rawName
  const resolvedParentMessageId = routeChannel?.parentMessageId ?? parentMessageId
  const resolvedCreatorId = routeChannel?.creatorId ?? creatorId
  const channelMeta = useMemo(() => ({
    parentChannelId: parentGroupDmId,
    creatorId: resolvedCreatorId,
    name: resolvedName,
  }), [parentGroupDmId, resolvedCreatorId, resolvedName])

  const memberView = useChannelMemberViewModel({
    serverId: null,
    isGroupDm: !isDmSidechat,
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
      onError: (error) => toastApiError(error, m.community_shell_sidebar_notif_update_failed()),
    })
  }, [setNotification, threadId])

  const {
    channelRefCandidates,
    channelRefCandidateSource,
    onChannelRefIntent,
  } = useCrossServerChannelRefCandidates()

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
      isDmSidechat={isDmSidechat}
      sidechatPeer={sidechatPeer}
      canRenameThread={isDmSidechat || Boolean(resolvedCreatorId && resolvedCreatorId === currentUser.id)}
      onNavigateParent={onNavigateParent}
      isPrivate={false}
      canShowLeaveChannel={isDmSidechat ? false : memberView.canShowLeaveChannel}
      onLeaveChannel={isDmSidechat ? undefined : memberView.onLeaveChannel}
      notificationLevel={notifLevel}
      inheritedNotificationLevel={parentNotifLevel}
      onSetNotificationLevel={handleSetNotifLevel}
      composerMembers={memberView.composerMembers}
      composerMentionCandidates={memberView.composerMentionCandidates}
      channelRefCandidates={channelRefCandidates}
      channelRefCandidateSource={channelRefCandidateSource}
      onChannelRefIntent={onChannelRefIntent}
      memberPanelProps={memberView.memberPanelProps}
      manageMembersDialog={memberView.manageMembersDialog}
      uiHandlers={uiHandlers}
      onOpenChild={onOpenThread}
      onOpenProfile={openProfile}
      resolveUserName={memberView.resolveUserName}
      embedded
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
  const desktopSlot = useDesktopSlotId()
  const focusedDesktop = desktopSlot !== null && breakpoint === "desktop"
  const tabActions = useOptionalDesktopTabActions()
  const openInTab = tabActions?.openInTab
  const closeActiveTab = tabActions?.closeActiveTab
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
  const knownDms = useDmProjection()
  const knownDmRow = knownDms?.find(dm => dm.id === dmId)
  const knownDm = Boolean(knownDmRow)
  const isGroupDm = routeChannel?.type === "group_dm"
    || verification.data?.type === "group_dm"
    || knownDmRow?.kind === "group_dm"
  const parentGroupDmId = (routeChannel?.type === "thread" && routeChannel.serverId === null ? routeChannel.parentChannelId : null)
    ?? (verification.data?.type === "thread" && verification.data.serverId === null ? verification.data.parentChannelId : null)
  const parentChannel = useRouteChannelProjection(parentGroupDmId)
  const knownParentDmRow = parentGroupDmId ? knownDms?.find((dm) => dm.id === parentGroupDmId) : undefined
  const isDmSidechat = Boolean(
    parentGroupDmId && (parentChannel?.type === "dm" || knownParentDmRow?.kind === "dm"),
  )
  const isGroupDmThread = Boolean(parentGroupDmId)
  const wasGroupScopedRef = useRef<{ id: string; dmSidechat: boolean; parentId: string | null } | null>(null)
  const blocked = verification.denialCode === "blocked"
  const exitedTarget = useRef<string | null>(null)

  useEffect(() => {
    if (isGroupDm || isGroupDmThread) {
      wasGroupScopedRef.current = { id: dmId, dmSidechat: isDmSidechat, parentId: parentGroupDmId }
    }
    if (!routeCommitted || blocked || verification.status !== "denied" || verification.identityKnown || knownDm) return
    const target = JSON.stringify([currentUser.id, dmId])
    if (exitedTarget.current === target) return
    exitedTarget.current = target
    const wasThis = wasGroupScopedRef.current?.id === dmId ? wasGroupScopedRef.current : null
    if (wasThis && !consumeVoluntaryGroupDmExit(dmId)) {
      toast(wasThis.dmSidechat
        ? m.community_channels_dm_no_access()
        : m.community_channels_group_no_access())
    }
    if (focusedDesktop) {
      closeDesktopSlotTab(desktopSlot, tabActions)
      return
    }
    const href = dmHref(dmId)
    const fallback = wasThis?.dmSidechat && wasThis.parentId ? dmHref(wasThis.parentId) : ME_ROOT
    const destination = consumeCommunityColdEntryFailure(currentUser.id, href)
      ? COMMUNITY_COLD_ENTRY_FALLBACK
      : fallback
    if (getLastMeLeaf() === dmId) clearLastMeLocation()
    runtime.ui.get().uiHandlers.cancelPendingNavigation?.()
    router.replace(destination)
  }, [
    currentUser.id, desktopSlot, dmId, focusedDesktop, isDmSidechat, isGroupDm, isGroupDmThread,
    parentGroupDmId, routeCommitted, router, runtime, tabActions, verification.status, verification.identityKnown, knownDm, blocked,
  ])

  const enterThread = useCallback((threadId: string) => {
    if (threadId !== dmId) startThreadOpenTimer(threadId, { preserve: "create" })
    if (focusedDesktop) { openInTab?.(dmHref(threadId), { activate: true }); return }
    const push = navigation?.push ?? router.push
    push(dmHref(threadId))
  }, [dmId, focusedDesktop, navigation, openInTab, router])

  const parentDmPath = parentGroupDmId ? dmHref(parentGroupDmId) : ME_ROOT
  const mobileThreadBackTarget = parentGroupDmId
    ? resolveMobileThreadBackTarget({
        returnHref: navigation?.mobileReturnHref, fallbackParentPath: parentDmPath, currentHref: dmHref(dmId),
      })
    : ME_ROOT

  const navigateParent = useCallback(() => {
    if (!parentGroupDmId) return
    if (focusedDesktop) { closeActiveTab?.({ force: true }); return }
    if (breakpoint === "mobile") {
      const goBackMobile = runtime.ui.get().uiHandlers.goBackMobile
      if (goBackMobile) return goBackMobile(mobileThreadBackTarget)
      if (navigation) navigation.replace(mobileThreadBackTarget, { resume: true })
      else router.replace(mobileThreadBackTarget)
      return
    }
    runtime.ui.get().uiHandlers.cancelPendingNavigation?.()
    ;(navigation?.push ?? router.push)(parentDmPath)
  }, [
    breakpoint, closeActiveTab, focusedDesktop, mobileThreadBackTarget,
    navigation, parentDmPath, parentGroupDmId, router, runtime,
  ])

  const exitGroup = useCallback(() => {
    if (focusedDesktop) { closeActiveTab?.({ force: true }); return }
    router.replace(ME_ROOT)
  }, [closeActiveTab, focusedDesktop, router])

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
    const threadName = routeChannel?.name
      ?? verification.data?.name
      ?? (isDmSidechat ? "" : home_demo_thread_title())
    const parentMessageId = routeChannel?.parentMessageId ?? verification.data?.parentMessageId ?? null
    const creatorId = routeChannel?.creatorId ?? verification.data?.creatorId ?? null
    const threadPane = (
      <GroupDmThreadPane
        key={JSON.stringify([currentUser.id, dmId])}
        threadId={dmId}
        parentGroupDmId={parentGroupDmId}
        sidechatParentDm={isDmSidechat ? (knownParentDmRow ?? null) : undefined}
        targetHref={targetHref}
        routeCommitted={routeCommitted}
        channelName={threadName}
        parentMessageId={parentMessageId}
        creatorId={creatorId}
        onNavigateParent={navigateParent}
        onOpenThread={enterThread}
      />
    )
    const showMobileBackdrop = Boolean(!focusedDesktop && routeFrame && breakpoint === "mobile" && mobileThreadBackTarget === parentDmPath)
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
                <main
                  data-testid={tid.threadSplit}
                  data-layout="full"
                  data-community-conversation-subtype="thread"
                  className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background"
                >
                  <section
                    data-alook="thread-panel"
                    data-testid={tid.threadSplitPanel}
                    aria-label={home_demo_thread_title()}
                    className="flex min-h-0 min-w-0 flex-1 flex-col"
                  >
                    {threadPane}
                  </section>
                </main>
              </div>,
              mobileThreadBackTarget,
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
            onExitGroupDm={exitGroup}
          />
        </ConversationResourceProvider>,
      )}
    </PendingSkeletonHost>,
  )
}
