"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { useCallback, useContext, useEffect, type ComponentProps, type ReactNode } from "react"
import { PinOff } from "lucide-react"
import { Pin } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { useQueryClient } from "@tanstack/react-query"
import { formatHandle, type NotifLevel } from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useCommunityRouter } from "@/contexts/community/module-route"
import { toastApiError } from "@/lib/api/client"
import { isAbortError } from "@/lib/errors"
import { useRenameChannel } from "@/hooks/community/mutations"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import { useToggleReactionApi } from "@/hooks/community/mutations"
import { ChannelHeader, type ChannelNotifLevel } from "@/components/community/channels/channel-header"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import { Composer } from "@/components/community/messages/composer/composer"
import { MessageChannelController } from "@/components/community/messages/list/message-channel-controller"
import { MessageContextSheet } from "@/components/community/messages/message-context-sheet"
import { MessagePaneNavigationProvider } from "@/components/community/messages/message-pane-navigation"
import { useAuthorMentionInsertion } from "@/components/community/messages/use-author-mention-insertion"
import { ThreadOpener } from "@/components/community/messages/thread-opener"
import { ThreadPanelActions } from "@/components/community/channels/thread-panel-actions"
import { ConversationSurface } from "./conversation-surface"
import { useConversationFollowingBots } from "./channel-following-bots"
import { buildMessageListProps } from "./build-message-list-props"
import {
  ChannelReadOnlyBadge,
  ChannelReadOnlyBanner,
  ChannelReadOnlyWriterNotice,
} from "./channel-read-only"
import type { MessageHeaderTitleState } from "./message-header"
import {
  formatQuoteSourceRef,
  type BlockQuotePayload,
  type ComposerQuoteInput,
} from "@/lib/community/messages/message-selection-quote"
import type { FileAttachment, ImagePreview } from "@/lib/community/models/message"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { RightPanel } from "@/components/community/shell/panel-types"
import type { ChannelMemberPanelProps } from "@/components/community/members/channel-member-view-model"
import { tid } from "@/lib/community/testids"
import { channelHref, dmHref } from "@/lib/community/navigation/community-route"
import { useConversationActivity } from "@/contexts/view-activity"
import {
  useClaimThreadOpenerReadHandoff,
  type ThreadOpenerReadHandoff,
} from "@/hooks/community/thread-opener-read-handoff"

const ignoreNestedThread = () => {}

export function ThreadChannelSurface({
  channelId,
  serverId,
  serverParam,
  channelName,
  channelTitleState = "ready",
  onRetryTitle,
  retryingTitle,
  viewer,
  canManagePins,
  anchorMessageId = null,
  anchorSeq = null,
  parentChannelId,
  parentMessageId,
  parentIsForum,
  threadOpenerHandoff,
  canRenameThread,
  onNavigateParent,
  isPrivate,
  isReadOnly = false,
  canPost = true,
  canManagePosters = false,
  canShowLeaveChannel,
  onLeaveChannel,
  isPinned = false,
  onTogglePin,
  notificationLevel,
  inheritedNotificationLevel,
  onSetNotificationLevel,
  composerMembers,
  composerMentionCandidates,
  channelRefCandidates,
  memberPanelProps,
  manageMembersDialog,
  uiHandlers,
  onOpenChild,
  onOpenProfile,
  resolveUserName,
  embedded = false,
  splitActions,
  layoutPending = false,
}: {
  channelId: string
  serverId: string | null
  serverParam: string | null
  channelName: string
  channelTitleState?: MessageHeaderTitleState
  onRetryTitle?: () => void
  retryingTitle?: boolean
  viewer: { id: string; name: string; discriminator?: string; avatar: string }
  canManagePins: boolean
  anchorMessageId?: string | null
  anchorSeq?: number | null
  parentChannelId: string | null
  parentMessageId: string | null
  parentIsForum: boolean
  threadOpenerHandoff?: ThreadOpenerReadHandoff | null
  canRenameThread: boolean
  onNavigateParent: () => void
  isPrivate?: boolean
  isReadOnly?: boolean
  canPost?: boolean
  canManagePosters?: boolean
  canShowLeaveChannel?: boolean
  onLeaveChannel?: () => Promise<void>
  isPinned?: boolean
  onTogglePin?: () => void
  notificationLevel: ChannelNotifLevel
  inheritedNotificationLevel?: NotifLevel
  onSetNotificationLevel: (level: ChannelNotifLevel) => void
  composerMembers: ComponentProps<typeof Composer>["members"]
  composerMentionCandidates: ComponentProps<typeof Composer>["mentionCandidates"]
  channelRefCandidates: ComponentProps<typeof Composer>["channelRefCandidates"]
  memberPanelProps: ChannelMemberPanelProps
  manageMembersDialog: ReactNode
  uiHandlers: {
    cancelPendingNavigation?: () => void
    navigate?: (serverId: string, channelId: string, options?: { seq?: number }) => void
    navigatePath?: (path: string) => void
    previewImage?: (image: ImagePreview) => void
    previewAttachment?: (attachment: FileAttachment) => void
  }
  onOpenChild: (childId: string) => void
  onOpenProfile: OpenProfile
  resolveUserName: (userId: string) => string
  embedded?: boolean
  splitActions?: { onFullscreen: () => void; onClose: () => void }
  layoutPending?: boolean
}) {
  const router = useCommunityRouter()
  const queryClient = useQueryClient()
  const routeFrame = useContext(CommunityRouteContext)
  const detectedBreakpoint = useBreakpoint()
  const breakpoint = routeFrame?.breakpoint ?? detectedBreakpoint
  const [rightPanel, setRightPanel] = useAtom(useCreateAtom<RightPanel>(null))
  const renameChannel = useRenameChannel()
  const renameView = useCommunityViewSource(JSON.stringify(["thread-rename", serverId, channelId]))
  const mentionInsertion = useAuthorMentionInsertion({
    members: composerMembers,
    viewerUserId: viewer.id,
  })
  const toggleReactionApi = useToggleReactionApi()
  const toggleOpenerReaction = useCallback((emoji: string) => {
    if (!parentChannelId || !parentMessageId) return
    if (serverId) {
      toggleReactionApi({
        serverId,
        channelId: parentChannelId,
        messageId: parentMessageId,
        emoji,
        userId: viewer.id,
      })
    } else {
      toggleReactionApi({
        dmId: parentChannelId,
        messageId: parentMessageId,
        emoji,
        userId: viewer.id,
      })
    }
  }, [parentChannelId, parentMessageId, serverId, toggleReactionApi, viewer.id])
  useClaimThreadOpenerReadHandoff(threadOpenerHandoff)
  const feed = useChannelMessageFeed({
    channelId,
    serverId,
    viewerUserId: viewer.id,
    anchorMessageId,
    anchorSeq,
    threadsEnabled: rightPanel === "threads",
  })
  const displayName = channelName
  const routeActive = useConversationActivity()
  const canWrite = canPost
  const inputActive = routeActive && feed.navigationBlocked === false && canWrite
  const compactActions = !!splitActions && !layoutPending
  const followingBots = useConversationFollowingBots(channelId, {
    enabled: feed.navigationBlocked === false,
  })
  const pinToggle = onTogglePin ? (
    <IconButton
      variant="ghost"
      size="icon-sm"
      data-testid={tid.threadHeaderPinToggle}
      aria-pressed={isPinned}
      tooltip={isPinned
        ? (parentIsForum ? "Unpin post" : "Unpin thread")
        : (parentIsForum ? "Pin post to top" : "Pin thread to top")}
      className={isPinned ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground"}
      onClick={onTogglePin}
    >
      {isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
    </IconButton>
  ) : null

  useEffect(() => {
    setRightPanel(null)
  }, [channelId, setRightPanel])

  const togglePanel = useCallback((panel: Exclude<RightPanel, null>) => {
    setRightPanel((current) => current === panel ? null : panel)
  }, [setRightPanel])
  const openPinned = useCallback(() => setRightPanel("pinned"), [setRightPanel])
  const insertQuote = useCallback((quote: ComposerQuoteInput) => {
    mentionInsertion.composerRef.current?.insertQuote(quote)
  }, [mentionInsertion.composerRef])
  const quoteOpenerBlock = useCallback((messageId: string, block: BlockQuotePayload, seq?: number) => {
    const registry = getCommunityDbRegistry(queryClient)
    const sourceRef = serverId
      ? (() => {
          const server = registry?.collections.servers.get(serverId)
          const parentChannel = parentChannelId ? registry?.collections.channels.get(parentChannelId) : undefined
          const serverHandle = server?.name && server?.discriminator
            ? formatHandle(server.name, server.discriminator)
            : null
          return formatQuoteSourceRef({
            kind: "channel",
            serverHandle,
            channelName: parentChannel?.name ?? null,
            seq: seq ?? null,
          })
        })()
      : formatQuoteSourceRef({ kind: "dm", seq: seq ?? null })
    mentionInsertion.composerRef.current?.insertQuote({
      messageId,
      ...block,
      ...(sourceRef ? { sourceRef } : {}),
      ...(typeof seq === "number" && seq >= 1 ? { sourceSeq: seq } : {}),
      ...(parentChannelId ? { sourceChannelId: parentChannelId } : {}),
    })
  }, [mentionInsertion.composerRef, parentChannelId, queryClient, serverId])
  const rename = !parentIsForum && canRenameThread
      ? async (name: string) => {
          const assert = renameView.capture()
          try {
            assert()
            await renameChannel.mutateAsync({ serverId, channelId, name })
            assert()
          } catch (error) {
            if (!isAbortError(error)) {
              assert()
              toastApiError(error, "Failed to rename")
            }
            throw error
          }
        }
      : undefined

  const opener = parentMessageId && !parentIsForum ? (
    <ThreadOpener
      parentMessageId={parentMessageId}
      parentChannelId={parentChannelId}
      serverId={serverId}
      viewerUserId={viewer.id}
      onOpenProfile={onOpenProfile}
      onToggleReaction={parentChannelId ? toggleOpenerReaction : undefined}
      resolveUserName={resolveUserName}
      resolveAuthorMentionText={mentionInsertion.resolveAuthorMentionText}
      onInsertMentionText={canWrite ? mentionInsertion.insertMentionText : undefined}
      onQuoteBlock={inputActive ? quoteOpenerBlock : undefined}
      onPreviewImage={(image) => uiHandlers.previewImage?.(image)}
      onPreviewAttachment={(attachment) => uiHandlers.previewAttachment?.(attachment)}
      onJump={parentChannelId
        ? (seq) => {
            uiHandlers.cancelPendingNavigation?.()
            const query = seq != null ? `?seq=${seq}` : ""
            const base = serverParam ? channelHref(serverParam, parentChannelId) : dmHref(parentChannelId)
            router.push(`${base}${query}`)
          }
        : undefined}
    />
  ) : undefined

  return (
    <MessageChannelController
      channelId={channelId}
      serverId={serverId}
      serverParam={serverParam}
      channelName={displayName}
      forumParentChannelId={parentChannelId ?? undefined}
      viewer={viewer}
      anchorMessageId={anchorMessageId}
      anchorSeq={anchorSeq}
      feed={feed}
      uiHandlers={uiHandlers}
      onOpenThread={ignoreNestedThread}
      onOpenPinned={openPinned}
      onInsertQuote={insertQuote}
      resolveUserName={resolveUserName}
    >
      {(controller) => (
        <MessagePaneNavigationProvider channelId={channelId} jumpToSeq={controller.jumpToSeq}>
        <ConversationSurface
          channelId={channelId}
          subtype="thread"
          embedded={embedded}
          loadingPending={controller.feed.isLoading}
          loadingPendingLabel="Loading thread"
          header={(
            <ChannelHeader
              channel={displayName}
              titleState={channelTitleState}
              onRetryTitle={onRetryTitle}
              retryingTitle={retryingTitle}
              kind="thread"
              rightPanel={rightPanel}
              onToggle={togglePanel}
              extraActions={(
                <>
                  {followingBots.toggle}
                  {pinToggle}
                </>
              )}
              noServerDefaultNotif={serverId === null && parentChannelId === null}
              defaultNotifLabel={serverId === null && parentChannelId !== null ? "Use group default" : undefined}
              notifLevel={notificationLevel}
              inheritedNotifLevel={inheritedNotificationLevel}
              onSetNotifLevel={onSetNotificationLevel}
              mobileBack={compactActions ? undefined : onNavigateParent}
              mobileBackDisplay="always"
              tools={{ threads: false, ...(serverId === null ? { pinned: false } : {}) }}
              onRename={parentChannelId && !compactActions ? rename : undefined}
              isPrivate={isPrivate}
              badge={isReadOnly ? <ChannelReadOnlyBadge /> : undefined}
              showLeave={!compactActions && canShowLeaveChannel}
              onLeave={!compactActions && onLeaveChannel ? async () => { await onLeaveChannel(); onNavigateParent() } : undefined}
              compactActions={compactActions}
              endActions={splitActions ? (
                <>
                  {compactActions ? followingBots.toggle : null}
                  {compactActions ? pinToggle : null}
                  <ThreadPanelActions
                    onFullscreen={splitActions.onFullscreen}
                    onClose={splitActions.onClose}
                  />
                </>
              ) : undefined}
            />
          )}
          headerTray={followingBots.tray}
          messageListProps={{
            ...buildMessageListProps(controller.feed),
            onOpenContextId: controller.openContextId,
            onOpenContextSeq: controller.openContextSeq,
            channel: displayName,
            kind: "thread",
            pinnedIds: controller.pinnedIds,
            onOpenThread: ignoreNestedThread,
            ...controller.threadActions,
            onReply: canWrite ? controller.threadActions.onReply : undefined,
            onCreateThread: undefined,
            onQuote: inputActive ? controller.threadActions.onQuote : undefined,
            onQuoteBlock: inputActive ? controller.threadActions.onQuoteBlock : undefined,
            onSubmitDecisionCard: canWrite ? controller.sendDecisionReply : undefined,
            onPin: canManagePins ? controller.threadActions.onPin : undefined,
            canModerateDelete: canManagePins && !isPrivate && Boolean(serverId),
            onOpenProfile,
            resolveUserName,
            resolveAuthorMentionText: mentionInsertion.resolveAuthorMentionText,
            onInsertMentionText: canWrite ? mentionInsertion.insertMentionText : undefined,
            scrollToMessageId: controller.scrollTargetId,
            hero: opener,
            viewerUserId: viewer.id,
            onScrollTargetConsumed: controller.consumeScrollTarget,
            onUserTakeover: controller.onUserTakeover ?? controller.feed.onUserTakeover,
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
                channel={displayName}
                context="thread"
                members={composerMembers}
                mentionCandidates={composerMentionCandidates}
                channelRefCandidates={channelRefCandidates}
                onJumpToQuote={controller.jumpToQuote}
                sendContract="accepted"
                onAcceptSend={controller.acceptMessage}
                onTyping={controller.handleTyping}
                replyingTo={controller.replyTo ?? undefined}
                onCancelReply={() => controller.setReplyTo(null)}
                autoFocus={breakpoint === "desktop"}
                deferEditorMount={breakpoint === "mobile"}
                draftKey={`${serverId ?? "dm"}/${channelId}`}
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
              pinned={controller.feed.pinned}
              pinnedLoading={controller.feed.pinnedLoading}
              pinnedKnown={controller.feed.pinnedKnown}
              pinnedError={controller.feed.pinnedError}
              onRetryPinned={controller.feed.retryPinned}
              threads={controller.feed.threads}
              threadsLoading={controller.feed.threadsLoading}
              threadsKnown={controller.feed.threadsKnown}
              threadsError={controller.feed.threadsError}
              onRetryThreads={controller.feed.retryThreads}
              onOpenThread={onOpenChild}
              onJumpToMessage={controller.jumpToSeq}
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
                serverId={(controller.contextTarget?.serverId ?? serverId) ?? undefined}
                type={(controller.contextTarget?.serverId ?? serverId) ? "channel" : "dm"}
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
      )}
    </MessageChannelController>
  )
}
