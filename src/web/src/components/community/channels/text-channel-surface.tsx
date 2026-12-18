"use client"

import { useCallback, useMemo, useState, type ComponentProps, type ReactNode } from "react"
import { useBreakpoint, type Breakpoint } from "@/hooks/use-mobile"
import { useReportSkeletonVisibility } from "@/hooks/use-pending-skeleton-host"
import { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import type { NotifLevel } from "@alook/shared"
import { ChannelHeader, type ChannelNotifLevel } from "@/components/community/channels/channel-header"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import type { ChannelMemberPanelProps } from "@/components/community/members/channel-member-view-model"
import { Composer } from "@/components/community/messages/composer/composer"
import { LazyMessageContextSheet as MessageContextSheet } from "@/components/community/messages/message-context-sheet-lazy"
import { MessagePaneNavigationProvider } from "@/components/community/messages/message-pane-navigation"
import { useAuthorMentionInsertion } from "@/components/community/messages/use-author-mention-insertion"
import {
  MessageChannelController,
} from "@/components/community/messages/list/message-channel-controller"
import type { ComposerQuoteInput } from "@/lib/community/messages/message-selection-quote"
import type { FileAttachment, ImagePreview } from "@/lib/community/models/message"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { RightPanel } from "@/components/community/shell/panel-types"
import { tid } from "@/lib/community/testids"
import { orderMembersByRecentSpeakers } from "@/lib/community/messages/mention-extension"
import { useConversationActivity } from "@/contexts/view-activity"
import { ConversationSurface } from "./conversation-surface"
import { buildMessageListProps } from "./build-message-list-props"
import {
  ChannelReadOnlyBanner,
  ChannelReadOnlyWriterNotice,
  PRIVATE_CHANNEL_LEAVE_DESCRIPTION,
} from "./channel-read-only"
import { UserPlus } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { EntityIcon } from "@/components/community/entity-icon"
import type { MessageHeaderTitleState } from "./message-header"

const PRIVATE_CHANNEL_SOLO_MESSAGE =
  "Only you are in this private channel — add members or bots to start chatting."

function isSoloPrivateChannelViewer({
  isPrivateChannel,
  known,
  loading,
  failed,
  hasMore,
  query,
  members,
  currentUserId,
}: {
  isPrivateChannel: boolean
  known: boolean
  loading: boolean
  failed: boolean
  hasMore: boolean
  query: string
  members: ReadonlyArray<{ userId: string }>
  currentUserId?: string
}): boolean {
  return (
    isPrivateChannel
    && known
    && !loading
    && !failed
    && !hasMore
    && !query.trim()
    && Boolean(currentUserId)
    && members.length === 1
    && members[0]?.userId === currentUserId
  )
}

export function TextChannelSurface({
  channelId,
  serverId,
  serverParam,
  channelName,
  channelTitleState = "ready",
  viewer,
  canManagePins,
  anchorMessageId = null,
  anchorSeq = null,
  silentAnchorRestore = false,
  onNavigateParent,
  isPrivate,
  isReadOnly = false,
  canPost = true,
  canManagePosters = false,
  canShowLeaveChannel,
  onLeaveChannel,
  notificationLevel,
  inheritedNotificationLevel,
  defaultNotificationHint,
  onSetNotificationLevel,
  composerMembers,
  composerMentionCandidates,
  channelRefCandidates,
  channelRefCandidateSource,
  onChannelRefIntent,
  memberPanelProps,
  manageMembersDialog,
  uiHandlers,
  onOpenThread,
  onOpenProfile,
  resolveUserName,
  breakpoint: breakpointProp,
  embedded = false,
  secondary = false,
}: {
  channelId: string
  serverId: string
  serverParam: string
  channelName: string
  channelTitleState?: MessageHeaderTitleState
  viewer: { id: string; name: string; discriminator?: string; avatar: string }
  canManagePins: boolean
  anchorMessageId?: string | null
  anchorSeq?: number | null
  silentAnchorRestore?: boolean
  onNavigateParent?: () => void
  isPrivate?: boolean
  isReadOnly?: boolean
  canPost?: boolean
  canManagePosters?: boolean
  canShowLeaveChannel?: boolean
  onLeaveChannel?: () => Promise<void>
  notificationLevel: ChannelNotifLevel
  inheritedNotificationLevel?: NotifLevel
  defaultNotificationHint?: string
  onSetNotificationLevel: (level: ChannelNotifLevel) => void
  composerMembers: ComponentProps<typeof Composer>["members"]
  composerMentionCandidates: ComponentProps<typeof Composer>["mentionCandidates"]
  channelRefCandidates: ComponentProps<typeof Composer>["channelRefCandidates"]
  channelRefCandidateSource?: ComponentProps<typeof Composer>["channelRefCandidateSource"]
  onChannelRefIntent?: ComponentProps<typeof Composer>["onChannelRefIntent"]
  memberPanelProps: ChannelMemberPanelProps
  manageMembersDialog: ReactNode
  uiHandlers: {
    navigate?: (serverId: string, channelId: string, options?: { seq?: number }) => void
    previewImage?: (image: ImagePreview) => void
    previewAttachment?: (attachment: FileAttachment) => void
  }
  onOpenThread: (threadId: string) => void
  onOpenProfile: OpenProfile
  resolveUserName: (userId: string) => string
  breakpoint?: Breakpoint
  embedded?: boolean
  secondary?: boolean
}) {
  const detectedBreakpoint = useBreakpoint()
  const breakpoint = breakpointProp ?? detectedBreakpoint
  const routeActive = useConversationActivity()
  const [panelState, setPanelState] = useState<{ channelId: string; panel: RightPanel }>({ channelId, panel: null })
  const rightPanel: RightPanel = panelState.channelId === channelId ? panelState.panel : null
  const setRightPanel = useCallback((next: RightPanel | ((current: RightPanel) => RightPanel)) => {
    setPanelState((current) => {
      const currentPanel = current.channelId === channelId ? current.panel : null
      const resolved = typeof next === "function" ? next(currentPanel) : next
      return current.channelId === channelId && current.panel === resolved ? current : { channelId, panel: resolved }
    })
  }, [channelId])
  const mentionInsertion = useAuthorMentionInsertion({
    members: composerMembers,
    viewerUserId: viewer.id,
  })
  const feed = useChannelMessageFeed({
    channelId,
    serverId,
    viewerUserId: viewer.id,
    anchorMessageId,
    anchorSeq,
    threadsEnabled: rightPanel === "threads",
  })
  useReportSkeletonVisibility(feed.messages.length === 0 && !feed.initialLoadError && Boolean(feed.isLoading))

  const togglePanel = useCallback((panel: Exclude<RightPanel, null>) => {
    setRightPanel((current) => current === panel ? null : panel)
  }, [setRightPanel])
  const handleOpenPinned = useCallback(() => {
    setRightPanel("pinned")
  }, [setRightPanel])
  const handleLeaveChannel = useMemo(() => (
    onLeaveChannel
      ? async () => {
          await onLeaveChannel()
          onNavigateParent?.()
        }
      : undefined
  ), [onLeaveChannel, onNavigateParent])
  const canWrite = canPost
  const inputActive = routeActive && feed.navigationBlocked === false && canWrite
  const insertQuote = useCallback((quote: ComposerQuoteInput) => {
    mentionInsertion.composerRef.current?.insertQuote(quote)
  }, [mentionInsertion.composerRef])
  const orderedComposerMembers = useMemo(
    () => orderMembersByRecentSpeakers(composerMembers, feed.messages),
    [composerMembers, feed.messages],
  )
  const isSoloPrivateChannel = isSoloPrivateChannelViewer({
    isPrivateChannel: Boolean(isPrivate),
    known: Boolean(memberPanelProps.membersKnown),
    loading: Boolean(memberPanelProps.membersLoading),
    failed: Boolean(memberPanelProps.membersFailed),
    hasMore: Boolean(memberPanelProps.membersHasMore),
    query: "",
    members: memberPanelProps.members,
    currentUserId: viewer.id,
  })
  const canAddSoloPrivateMembers = Boolean(memberPanelProps.onAddMember) && memberPanelProps.memberActionsEnabled !== false
  const soloPrivateHero = isSoloPrivateChannel ? (
    <>
      <div data-slot="message-list-hero-icon" className="mt-4 mb-2 grid size-12 place-items-center rounded-full bg-muted/60">
        <EntityIcon kind="text" className="text-xl text-muted-foreground" />
      </div>
      <h2 className="text-2xl font-semibold leading-tight">{channelName}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {PRIVATE_CHANNEL_SOLO_MESSAGE}
      </p>
      {canAddSoloPrivateMembers && memberPanelProps.onAddMember ? (
        <div className="mt-4">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 gap-1.5 sm:min-h-9"
            onClick={memberPanelProps.onAddMember}
          >
            <UserPlus aria-hidden="true" className="size-4" />
            Add members
          </Button>
        </div>
      ) : null}
    </>
  ) : undefined

  const headerElement = useMemo(() => (
    <ChannelHeader
      channel={channelName}
      titleState={channelTitleState}
      kind="text"
      rightPanel={rightPanel}
      onToggle={togglePanel}
      notifLevel={notificationLevel}
      inheritedNotifLevel={inheritedNotificationLevel}
      defaultNotifHint={defaultNotificationHint}
      onSetNotifLevel={onSetNotificationLevel}
      mobileBack={onNavigateParent}
      isPrivate={isPrivate}
      isReadOnly={isReadOnly}
      leaveDescription={isPrivate ? PRIVATE_CHANNEL_LEAVE_DESCRIPTION : undefined}
      showLeave={canShowLeaveChannel}
      onLeave={handleLeaveChannel}
    />
  ), [
    canShowLeaveChannel,
    channelName,
    channelTitleState,
    defaultNotificationHint,
    handleLeaveChannel,
    inheritedNotificationLevel,
    isPrivate,
    isReadOnly,
    notificationLevel,
    onNavigateParent,
    onSetNotificationLevel,
    rightPanel,
    togglePanel,
  ])

  return (
    <MessageChannelController
      channelId={channelId}
      serverId={serverId}
      serverParam={serverParam}
      channelName={channelName}
      viewer={viewer}
      anchorMessageId={anchorMessageId}
      anchorSeq={anchorSeq}
      silentAnchorRestore={silentAnchorRestore}
      feed={feed}
      uiHandlers={uiHandlers}
      onOpenThread={onOpenThread}
      onOpenPinned={handleOpenPinned}
      onInsertQuote={insertQuote}
      resolveUserName={resolveUserName}
    >
      {(controller) => (
        <MessagePaneNavigationProvider channelId={channelId} jumpToSeq={controller.jumpToSeq}>
        <ConversationSurface
          channelId={channelId}
          subtype="text"
          embedded={embedded}
          secondary={secondary}
          loadingPending={feed.isLoading}
          loadingPendingLabel="Loading conversation"
          header={headerElement}
          messageListProps={{
            ...buildMessageListProps(feed),
            hero: soloPrivateHero,
            onOpenContextId: controller.openContextId,
            onOpenContextSeq: controller.openContextSeq,
            channel: channelName,
            pinnedIds: controller.pinnedIds,
            onOpenThread,
            ...controller.messageActions,
            ...(canWrite ? {} : { onReply: undefined, onCreateThread: undefined }),
            onQuote: inputActive ? controller.messageActions.onQuote : undefined,
            onQuoteBlock: inputActive ? controller.messageActions.onQuoteBlock : undefined,
            onSubmitDecisionCard: canWrite ? controller.sendDecisionReply : undefined,
            onPin: canManagePins ? controller.messageActions.onPin : undefined,
            canModerateDelete: canManagePins && !isPrivate && Boolean(serverId),
            onOpenProfile,
            resolveUserName,
            resolveAuthorMentionText: mentionInsertion.resolveAuthorMentionText,
            onInsertMentionText: canWrite ? mentionInsertion.insertMentionText : undefined,
            scrollToMessageId: controller.scrollTargetId,
            viewerUserId: viewer.id,
            onScrollTargetConsumed: controller.consumeScrollTarget,
            onUserTakeover: controller.onUserTakeover ?? feed.onUserTakeover,
            localSubmitVersion: controller.localSubmitVersion,
            typingScope: controller.typingScope,
            typingUsers: controller.typingUsers,
            composerAccessoryEnd: canWrite && isReadOnly ? (
              <ChannelReadOnlyWriterNotice
                inline
                canManagePosters={canManagePosters}
                onManagePosters={canManagePosters ? () => setRightPanel("members") : undefined}
              />
            ) : undefined,
            embedded,
            secondary,
          }}
          footerProps={{
            "data-onboarding-target": "channel-composer",
            "data-testid": tid.channelComposerShell,
            inert: canWrite ? !inputActive : undefined,
          }}
          inputActive={inputActive}
          footer={canWrite ? (
            <Composer
                ref={mentionInsertion.composerRef}
                channel={channelName}
                context="channel"
                members={orderedComposerMembers}
                mentionCandidates={composerMentionCandidates}
                channelRefCandidates={channelRefCandidates}
                channelRefCandidateSource={channelRefCandidateSource}
                onChannelRefIntent={onChannelRefIntent}
                onJumpToQuote={controller.jumpToQuote}
                sendContract="accepted"
                enableMemes
                onAcceptSend={controller.acceptMessage}
                onTyping={controller.handleTyping}
                replyingTo={controller.replyTo ?? undefined}
                onCancelReply={controller.clearReply}
                autoFocus={breakpoint === "desktop" && !embedded && !secondary}
                deferEditorMount={breakpoint !== "unknown" || embedded || secondary}
                draftKey={`${serverId}/${channelId}`}
              />
          ) : (
            <ChannelReadOnlyBanner />
          )}
          sidePanel={(
            <CommunityPanel
              open={rightPanel !== null}
              onOpenChange={(open) => { if (!open) setRightPanel(null) }}
              kind={rightPanel}
              {...memberPanelProps}
              pinned={feed.pinned}
              pinnedLoading={feed.pinnedLoading}
              pinnedKnown={feed.pinnedKnown}
              pinnedError={feed.pinnedError}
              onRetryPinned={feed.retryPinned}
              threads={feed.threads}
              threadsLoading={feed.threadsLoading}
              threadsKnown={feed.threadsKnown}
              threadsError={feed.threadsError}
              onRetryThreads={feed.retryThreads}
              onOpenThread={onOpenThread}
              onOpenProfile={onOpenProfile}
              onJumpToMessage={controller.jumpToSeq}
            />
          )}
          dialogs={(
            <>
              {manageMembersDialog}
              <MessageContextSheet
                open={controller.contextTarget !== null}
                onOpenChange={(open) => { if (!open) controller.setContextTarget(null) }}
                channelId={controller.contextTarget?.channelId ?? channelId}
                serverId={controller.contextTarget?.serverId ?? serverId}
                channelLabel={controller.contextTarget?.label}
                targetSeq={controller.contextTarget?.seq ?? null}
                targetMessageId={controller.contextTarget?.messageId}
                pinnedIds={controller.pinnedIds}
                onOpenProfile={onOpenProfile}
                resolveUserName={resolveUserName}
                onReply={canWrite ? controller.onSheetReply : undefined}
                canManagePins={canManagePins}
                onOpenPinned={() => setRightPanel("pinned")}
              />
            </>
          )}
        />
        </MessagePaneNavigationProvider>
      )}
    </MessageChannelController>
  )
}
