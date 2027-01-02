"use client"

import { errors_lazy_target_pinned_messages } from "#paraglide/messages/errors_lazy_target_pinned_messages"
import { useCallback, useMemo, useState, type ComponentProps, type ReactNode } from "react"
import * as msg from "#paraglide/messages"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useReportSkeletonVisibility } from "@/hooks/use-pending-skeleton-host"
import { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import type { ChannelMemberPanelProps } from "@/components/community/members/channel-member-view-model"
import { Composer } from "@/components/community/messages/composer/composer"
import { LazyMessageContextSheet as MessageContextSheet } from "@/components/community/messages/message-context-sheet-lazy"
import { MessagePaneNavigationProvider } from "@/components/community/messages/message-pane-navigation"
import { useAuthorMentionInsertion } from "@/components/community/messages/use-author-mention-insertion"
import { MessageChannelController } from "@/components/community/messages/list/message-channel-controller"
import type { ComposerQuoteInput } from "@/lib/community/messages/message-selection-quote"
import type { FileAttachment, ImagePreview, Msg } from "@/lib/community/models/message"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { RightPanel } from "@/components/community/shell/panel-types"
import { tid } from "@/lib/community/testids"
import { orderMembersByRecentSpeakers } from "@/lib/community/messages/composer-candidate-helpers"
import { useConversationActivity } from "@/contexts/view-activity"
import type { NotifLevel } from "@alook/shared"
import type { ChannelNotifLevel } from "@/components/community/channels/channel-header"
import type { MessageHeaderTitleState } from "./message-header"
import { ConversationSurface } from "./conversation-surface"
import type { MessageListProps } from "@/components/community/messages/list/message-list"
import { buildMessageListProps } from "./build-message-list-props"
import { ChannelReadOnlyBanner, ChannelReadOnlyWriterNotice } from "./channel-read-only"

const EMPTY_PINNED: Msg[] = []
const channelPinnedBarLazy = createPreloadableLazy(
  () => import("./channel-pinned-bar").then((m) => m.ChannelPinnedBar),
  undefined,
  { stage: "pinned messages", displayLabel: errors_lazy_target_pinned_messages },
)
const LazyChannelPinnedBar = channelPinnedBarLazy.Component

export function preloadChannelPinnedBar(): Promise<void> {
  return channelPinnedBarLazy.preload().then(() => undefined, () => undefined)
}

export type SharedChannelSurfaceProps = {
  channelId: string
  channelName: string
  channelTitleState?: MessageHeaderTitleState
  viewer: { id: string; name: string; discriminator?: string; avatar: string }
  canManagePins: boolean
  anchorMessageId?: string | null
  anchorSeq?: number | null
  silentAnchorRestore?: boolean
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
    cancelPendingNavigation?: () => void
    navigate?: (serverId: string, channelId: string, options?: { seq?: number }) => void
    navigatePath?: (path: string) => void
    previewImage?: (image: ImagePreview) => void
    previewAttachment?: (attachment: FileAttachment) => void
  }
  onOpenProfile: OpenProfile
  resolveUserName: (userId: string) => string
  embedded?: boolean
  deferColdSwitchMount?: boolean
}

export function useChannelRightPanel(channelId: string) {
  const [panelState, setPanelState] = useState<{ channelId: string; panel: RightPanel }>({ channelId, panel: null })
  const rightPanel: RightPanel = panelState.channelId === channelId ? panelState.panel : null
  const setRightPanel = useCallback((next: RightPanel | ((current: RightPanel) => RightPanel)) => {
    setPanelState((current) => {
      const currentPanel = current.channelId === channelId ? current.panel : null
      const resolved = typeof next === "function" ? next(currentPanel) : next
      return current.channelId === channelId && current.panel === resolved ? current : { channelId, panel: resolved }
    })
  }, [channelId])
  const togglePanel = useCallback((panel: Exclude<RightPanel, null>) => {
    setRightPanel((current) => (current === panel ? null : panel))
  }, [setRightPanel])
  const openPinned = useCallback(() => setRightPanel("pinned"), [setRightPanel])
  return { rightPanel, setRightPanel, togglePanel, openPinned }
}

export function useChannelSurfaceFeed({
  channelId,
  serverId,
  viewerUserId,
  anchorMessageId,
  anchorSeq,
  rightPanel,
  composerMembers,
  canPost,
}: {
  channelId: string
  serverId: string | null
  viewerUserId: string
  anchorMessageId: string | null
  anchorSeq: number | null
  rightPanel: RightPanel
  composerMembers: ComponentProps<typeof Composer>["members"]
  canPost: boolean
}) {
  const routeActive = useConversationActivity()
  const mentionInsertion = useAuthorMentionInsertion({ members: composerMembers, viewerUserId })
  const feed = useChannelMessageFeed({
    channelId,
    serverId,
    viewerUserId,
    anchorMessageId,
    anchorSeq,
    threadsEnabled: rightPanel === "threads",
  })
  useReportSkeletonVisibility(feed.messages.length === 0 && !feed.initialLoadError && Boolean(feed.isLoading))
  const orderedComposerMembers = useMemo(
    () => orderMembersByRecentSpeakers(composerMembers, feed.messages),
    [composerMembers, feed.messages],
  )
  const insertQuote = useCallback((quote: ComposerQuoteInput) => {
    mentionInsertion.composerRef.current?.insertQuote(quote)
  }, [mentionInsertion.composerRef])
  return {
    feed,
    mentionInsertion,
    orderedComposerMembers,
    insertQuote,
    inputActive: routeActive && feed.navigationBlocked === false && canPost,
  }
}

export function ChannelMessageSurfaceShell({
  subtype,
  channelId,
  serverId,
  serverParam,
  channelName,
  forumParentChannelId,
  viewer,
  canManagePins,
  anchorMessageId = null,
  anchorSeq = null,
  silentAnchorRestore = false,
  isPrivate,
  isReadOnly = false,
  canPost = true,
  canManagePosters = false,
  inputActive,
  feed,
  mentionInsertion,
  orderedComposerMembers,
  composerMentionCandidates,
  channelRefCandidates,
  channelRefCandidateSource,
  onChannelRefIntent,
  memberPanelProps,
  manageMembersDialog,
  uiHandlers,
  rightPanel,
  setRightPanel,
  openPinned,
  insertQuote,
  onOpenThread,
  onOpenPanelThread,
  onOpenProfile,
  resolveUserName,
  header,
  hero,
  emptyStateTelemetry,
  composerAccessoryEnd,
  composerPlaceholder,
  autoFocusComposer,
  deferEditorMount,
  deferEditorDelayMs,
  draftKey,
  embedded = false,
  secondary,
  deferColdSwitchMount,
  passContextSheetType = false,
}: SharedChannelSurfaceProps & {
  subtype: "text" | "thread"
  serverId: string | null
  serverParam: string | null
  forumParentChannelId?: string
  inputActive: boolean
  feed: ReturnType<typeof useChannelMessageFeed>
  mentionInsertion: ReturnType<typeof useAuthorMentionInsertion>
  orderedComposerMembers: ComponentProps<typeof Composer>["members"]
  rightPanel: RightPanel
  setRightPanel: (next: RightPanel | ((current: RightPanel) => RightPanel)) => void
  openPinned: () => void
  insertQuote: (quote: ComposerQuoteInput) => void
  onOpenThread: (threadId: string) => void
  onOpenPanelThread: (threadId: string) => void
  header: ReactNode
  hero?: ReactNode
  emptyStateTelemetry?: MessageListProps["emptyStateTelemetry"]
  composerAccessoryEnd?: ReactNode
  composerPlaceholder?: string
  autoFocusComposer: boolean
  deferEditorMount: boolean
  deferEditorDelayMs?: number
  draftKey: string
  secondary?: boolean
  passContextSheetType?: boolean
}) {
  const canWrite = canPost
  const isThread = subtype === "thread"
  const readOnlyAccessory = canWrite && isReadOnly ? (
    <ChannelReadOnlyWriterNotice
      inline
      canManagePosters={canManagePosters}
      onManagePosters={canManagePosters ? () => setRightPanel("members") : undefined}
    />
  ) : null
  const trailingAccessory = canWrite && composerAccessoryEnd && readOnlyAccessory ? (
    <div className="flex h-full items-center gap-1.5">
      {composerAccessoryEnd}
      {readOnlyAccessory}
    </div>
  ) : (canWrite ? composerAccessoryEnd : null) ?? readOnlyAccessory ?? undefined

  return (
    <MessageChannelController
      channelId={channelId}
      serverId={serverId}
      serverParam={serverParam}
      channelName={channelName}
      forumParentChannelId={forumParentChannelId}
      viewer={viewer}
      anchorMessageId={anchorMessageId}
      anchorSeq={anchorSeq}
      silentAnchorRestore={silentAnchorRestore}
      feed={feed}
      uiHandlers={uiHandlers}
      onOpenThread={onOpenThread}
      onOpenPinned={openPinned}
      onInsertQuote={insertQuote}
      resolveUserName={resolveUserName}
    >
      {(controller) => {
        const actions = isThread ? controller.threadActions : controller.messageActions
        const activeFeed = isThread ? controller.feed : feed
        const pinned = activeFeed.pinned ?? EMPTY_PINNED
        const contextServerId = controller.contextTarget?.serverId ?? serverId

        return (
          <MessagePaneNavigationProvider channelId={channelId} jumpToSeq={controller.jumpToSeq}>
            <ConversationSurface
              channelId={channelId}
              subtype={subtype}
              embedded={embedded}
              {...(isThread ? {} : { secondary })}
              loadingPending={activeFeed.isLoading}
              loadingPendingLabel={
                isThread
                  ? msg.community_channels_loading_thread()
                  : msg.community_channels_loading_conversation()
              }
              navSeqKey={anchorSeq}
              header={header}
              topOverlay={serverId !== null && (pinned.length > 0 || rightPanel === "pinned") ? (
                <LazyChannelPinnedBar
                  pinned={pinned}
                  pinnedLoading={activeFeed.pinnedLoading}
                  pinnedKnown={activeFeed.pinnedKnown}
                  pinnedError={activeFeed.pinnedError}
                  onRetryPinned={activeFeed.retryPinned}
                  open={rightPanel === "pinned"}
                  onOpenChange={(nextOpen) => setRightPanel((cur) => (
                    nextOpen ? "pinned" : cur === "pinned" ? null : cur
                  ))}
                  canManagePins={canManagePins}
                  onJumpToMessage={controller.jumpToSeq}
                  onUnpinMessage={canManagePins ? actions.onUnpin : undefined}
                  onOpenProfile={onOpenProfile}
                  onPreviewImage={actions.onPreviewImage}
                  onPreviewAttachment={actions.onPreviewAttachment}
                />
              ) : undefined}
              messageListProps={{
                ...buildMessageListProps(activeFeed),
                hero,
                emptyStateTelemetry,
                hasFloatingTopBar: serverId !== null && pinned.length > 0,
                onOpenContextId: controller.openContextId,
                onOpenContextSeq: controller.openContextSeq,
                channel: channelName,
                ...(isThread ? { kind: "thread" as const } : {}),
                pinnedIds: controller.pinnedIds,
                onOpenThread,
                ...actions,
                ...(isThread
                  ? { onReply: canWrite ? actions.onReply : undefined, onCreateThread: undefined }
                  : canWrite
                    ? {}
                    : { onReply: undefined, onCreateThread: undefined }),
                onQuote: inputActive ? actions.onQuote : undefined,
                onQuoteBlock: inputActive ? actions.onQuoteBlock : undefined,
                onResendMessageText: canWrite ? controller.acceptMessage : undefined,
                onSubmitDecisionCard: canWrite ? controller.sendDecisionReply : undefined,
                onPin: canManagePins ? actions.onPin : undefined,
                canModerateDelete: canManagePins && !isPrivate && Boolean(serverId),
                onOpenProfile,
                resolveUserName,
                resolveAuthorMentionText: mentionInsertion.resolveAuthorMentionText,
                onInsertMentionText: canWrite ? mentionInsertion.insertMentionText : undefined,
                scrollToMessageId: controller.scrollTargetId,
                viewerUserId: viewer.id,
                onScrollTargetConsumed: controller.consumeScrollTarget,
                onUserTakeover: controller.onUserTakeover ?? activeFeed.onUserTakeover,
                localSubmitVersion: controller.localSubmitVersion,
                typingScope: controller.typingScope,
                typingUsers: controller.typingUsers,
                composerAccessoryEnd: trailingAccessory,
                ...(isThread ? {} : { embedded, secondary }),
                ...(deferColdSwitchMount ? { deferColdSwitchMount: true } : {}),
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
                  context={isThread ? "thread" : "channel"}
                  members={orderedComposerMembers}
                  mentionCandidates={composerMentionCandidates}
                  channelRefCandidates={channelRefCandidates}
                  channelRefCandidateSource={channelRefCandidateSource}
                  onChannelRefIntent={onChannelRefIntent}
                  onJumpToQuote={controller.jumpToQuote}
                  sendContract="accepted"
                  enableMemes
                  enableSlashSkills
                  onAcceptSend={controller.acceptMessage}
                  onTyping={controller.handleTyping}
                  placeholder={composerPlaceholder}
                  replyingTo={controller.replyTo ?? undefined}
                  onCancelReply={isThread ? () => controller.setReplyTo(null) : controller.clearReply}
                  autoFocus={autoFocusComposer}
                  deferEditorMount={deferEditorMount}
                  deferEditorDelayMs={deferEditorDelayMs}
                  deferEditorPaused={autoFocusComposer && (!inputActive || activeFeed.isLoading)}
                  draftKey={draftKey}
                />
              ) : (
                <ChannelReadOnlyBanner />
              )}
              sidePanel={(
                <CommunityPanel
                  open={rightPanel !== null && rightPanel !== "pinned"}
                  onOpenChange={(open) => { if (!open) setRightPanel(null) }}
                  kind={rightPanel === "pinned" ? null : rightPanel}
                  {...memberPanelProps}
                  threads={activeFeed.threads}
                  threadsLoading={activeFeed.threadsLoading}
                  threadsKnown={activeFeed.threadsKnown}
                  threadsError={activeFeed.threadsError}
                  onRetryThreads={activeFeed.retryThreads}
                  onOpenThread={onOpenPanelThread}
                  onOpenProfile={onOpenProfile}
                />
              )}
              dialogs={(
                <>
                  {manageMembersDialog}
                  <MessageContextSheet
                    open={controller.contextTarget !== null}
                    onOpenChange={(open) => { if (!open) controller.setContextTarget(null) }}
                    channelId={controller.contextTarget?.channelId ?? channelId}
                    serverId={contextServerId ?? undefined}
                    {...(passContextSheetType ? { type: contextServerId ? ("channel" as const) : ("dm" as const) } : {})}
                    channelLabel={controller.contextTarget?.label}
                    targetSeq={controller.contextTarget?.seq ?? null}
                    targetMessageId={controller.contextTarget?.messageId}
                    pinnedIds={controller.pinnedIds}
                    onOpenProfile={onOpenProfile}
                    resolveUserName={resolveUserName}
                    onReply={canWrite ? controller.onSheetReply : undefined}
                    canManagePins={canManagePins}
                    onOpenPinned={openPinned}
                  />
                </>
              )}
            />
          </MessagePaneNavigationProvider>
        )
      }}
    </MessageChannelController>
  )
}
