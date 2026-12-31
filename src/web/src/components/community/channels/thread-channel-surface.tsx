"use client"

import * as m from "#paraglide/messages"
import { community_channels_thread_dm_intro } from "#paraglide/messages/community_channels_thread_dm_intro"
import { useCallback, useContext } from "react"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { useDesktopSlotId, useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { useQueryClient } from "@tanstack/react-query"
import { formatHandle } from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useCommunityRouter } from "@/contexts/community/module-route"
import { toastApiError } from "@/lib/api/client"
import { isAbortError } from "@/lib/errors"
import { useDeleteChannel, useRenameChannel, useToggleReactionApi } from "@/hooks/community/mutations"
import { consumeVoluntaryGroupDmExit, markVoluntaryGroupDmExit } from "@/hooks/community/use-group-dm-mutations"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { tid } from "@/lib/community/testids"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { Avatar } from "@/components/community/community-avatar"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { ThreadOpener } from "@/components/community/messages/thread-opener"
import type { Presence } from "@/lib/community/models/people"
import { formatQuoteSourceRef, type BlockQuotePayload } from "@/lib/community/messages/message-selection-quote"
import { channelHref, dmHref } from "@/lib/community/navigation/community-route"
import { readCommunityApplicationPathname } from "@/lib/community/navigation/application-location"
import {
  DELETE_BOT_CHAT_DIALOG_COPY,
  exitDeletedBotChatTarget,
  normalizeSidechatTopic,
} from "@/lib/community/channels/dm-cache"
import {
  useClaimThreadOpenerReadHandoff,
  type ThreadOpenerReadHandoff,
} from "@/hooks/community/thread-opener-read-handoff"
import {
  ChannelMessageSurfaceShell,
  useChannelRightPanel,
  useChannelSurfaceFeed,
  type SharedChannelSurfaceProps,
} from "./channel-message-surface"
import { ArchivedForumPostNotice } from "./archived-post-notice"

const ignoreNestedThread = () => {}

export function ThreadChannelSurface(props: SharedChannelSurfaceProps & {
  serverId: string | null
  serverParam: string | null
  onRetryTitle?: () => void
  retryingTitle?: boolean
  parentChannelId: string | null
  parentMessageId: string | null
  parentIsForum: boolean
  isArchivedForumPost?: boolean
  canRestoreArchivedPost?: boolean
  forumPostTags?: string[]
  isDmSidechat?: boolean
  sidechatPeer?: { userId: string; name: string; avatar: string; presence?: Presence } | null
  threadOpenerHandoff?: ThreadOpenerReadHandoff | null
  canRenameThread: boolean
  onNavigateParent: () => void
  onOpenChild: (childId: string) => void
}) {
  const {
    channelId,
    serverId,
    serverParam,
    channelName,
    channelTitleState = "ready",
    onRetryTitle,
    retryingTitle,
    viewer,
    anchorMessageId = null,
    anchorSeq = null,
    parentChannelId,
    parentMessageId,
    parentIsForum,
    isArchivedForumPost = false,
    canRestoreArchivedPost = false,
    forumPostTags,
    isDmSidechat = false,
    sidechatPeer = null,
    threadOpenerHandoff,
    canRenameThread,
    onNavigateParent,
    isPrivate,
    isReadOnly = false,
    canPost = true,
    canShowLeaveChannel,
    onLeaveChannel,
    notificationLevel,
    inheritedNotificationLevel,
    defaultNotificationHint,
    onSetNotificationLevel,
    composerMembers,
    uiHandlers,
    onOpenChild,
    onOpenProfile,
    resolveUserName,
  } = props
  const router = useCommunityRouter()
  const queryClient = useQueryClient()
  const routeFrame = useContext(CommunityRouteContext)
  const detectedBreakpoint = useBreakpoint()
  const breakpoint = routeFrame?.breakpoint ?? detectedBreakpoint
  const desktopSlot = useDesktopSlotId()
  const focusedDesktop = desktopSlot !== null && breakpoint === "desktop"
  const tabActions = useOptionalDesktopTabActions()
  const openInTab = tabActions?.openInTab
  const tabActionsRef = useLatestRef(tabActions)
  const { rightPanel, setRightPanel, togglePanel, openPinned } = useChannelRightPanel(channelId)
  const renameChannel = useRenameChannel()
  const deleteChannel = useDeleteChannel()
  const renameView = useCommunityViewSource(JSON.stringify(["thread-rename", serverId, channelId]))
  const deleteView = useCommunityViewSource(JSON.stringify(["thread-delete", serverId, channelId]))
  const toggleReactionApi = useToggleReactionApi()
  const toggleOpenerReaction = useCallback((emoji: string) => {
    if (!parentChannelId || !parentMessageId) return
    toggleReactionApi(
      serverId
        ? { serverId, channelId: parentChannelId, messageId: parentMessageId, emoji, userId: viewer.id }
        : { dmId: parentChannelId, messageId: parentMessageId, emoji, userId: viewer.id },
    )
  }, [parentChannelId, parentMessageId, serverId, toggleReactionApi, viewer.id])
  useClaimThreadOpenerReadHandoff(threadOpenerHandoff)
  const surfaceFeed = useChannelSurfaceFeed({
    channelId,
    serverId,
    viewerUserId: viewer.id,
    anchorMessageId,
    anchorSeq,
    rightPanel,
    composerMembers,
    canPost,
  })
  const { mentionInsertion, inputActive } = surfaceFeed
  const canWrite = canPost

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
            toastApiError(error, m.community_channels_thread_rename_failed())
          }
          throw error
        }
      }
    : undefined

  const deleteSidechat = isDmSidechat && parentChannelId
    ? async () => {
        const assert = deleteView.capture()
        const startingPath = readCommunityApplicationPathname()
        const startingSlot = desktopSlot
        markVoluntaryGroupDmExit(channelId)
        try {
          assert()
          await deleteChannel.mutateAsync({ serverId: null, channelId, parentChannelId })
        } catch (error) {
          consumeVoluntaryGroupDmExit(channelId)
          if (!isAbortError(error)) {
            assert()
            toastApiError(error, m.community_channels_dm_delete_chat_failed())
          }
          throw error
        }
        try {
          assert.assertOwner()
        } catch {
          return
        }
        exitDeletedBotChatTarget({
          channelId,
          focusedDesktop,
          startingPath,
          startingSlot,
          tabActions: tabActionsRef.current,
          onFallbackNavigate: onNavigateParent,
        })
      }
    : undefined

  const opener = parentMessageId && !parentIsForum && !isDmSidechat ? (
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
            const query = seq != null ? `?seq=${seq}` : ""
            const base = serverParam ? channelHref(serverParam, parentChannelId) : dmHref(parentChannelId)
            const href = `${base}${query}`
            if (focusedDesktop) {
              openInTab?.(href, { activate: true })
              return
            }
            uiHandlers.cancelPendingNavigation?.()
            router.push(href)
          }
        : undefined}
    />
  ) : undefined

  const sidechatBotName = sidechatPeer?.name?.trim() || m.community_bots_privacy_bot_label()
  const sidechatTopic = normalizeSidechatTopic(channelName)
  const sidechatAvatar = (size: number) => sidechatPeer
    && <Avatar label={sidechatPeer.avatar} seed={sidechatPeer.userId} size={size} presence={sidechatPeer.presence} />
  const hero = isDmSidechat ? (
    <>
      {sidechatPeer && <div className="mt-4 mb-2">{sidechatAvatar(48)}</div>}
      <h2 className="text-2xl font-semibold leading-tight">{sidechatBotName}</h2>
      {sidechatTopic && (
        <p data-slot="sidechat-hero-topic" className="mt-0.5 text-sm font-medium text-foreground/80 wrap-break-word">
          {sidechatTopic}
        </p>
      )}
      <p className="mt-1 text-sm text-muted-foreground">
        {community_channels_thread_dm_intro()}
      </p>
    </>
  ) : opener

  const header = (
    <ChannelHeader
      channel={isDmSidechat ? sidechatBotName : channelName}
      titleState={channelTitleState}
      onRetryTitle={onRetryTitle}
      retryingTitle={retryingTitle}
      kind="thread"
      {...(isDmSidechat ? {
        leadingIcon: sidechatAvatar(24),
        secondaryTopic: { value: sidechatTopic, placeholder: m.community_channels_thread_untitled() },
        allowFreeformRename: true,
        renameValue: sidechatTopic,
        renameTitle: m.community_channels_thread_rename_chat(),
        onDelete: deleteSidechat,
        deleteLabel: DELETE_BOT_CHAT_DIALOG_COPY.label,
        deleteTitle: DELETE_BOT_CHAT_DIALOG_COPY.title,
        deleteDescription: DELETE_BOT_CHAT_DIALOG_COPY.description,
        deleteTestId: tid.dmBotSidechatHeaderDelete,
      } : {})}
      rightPanel={rightPanel}
      onToggle={togglePanel}
      noServerDefaultNotif={serverId === null && parentChannelId === null}
      defaultNotifLabel={serverId === null && parentChannelId !== null
        ? (isDmSidechat
          ? m.community_channels_thread_use_dm_default()
          : m.community_channels_thread_use_group_default())
        : undefined}
      notifLevel={notificationLevel}
      inheritedNotifLevel={inheritedNotificationLevel}
      defaultNotifHint={defaultNotificationHint}
      onSetNotifLevel={onSetNotificationLevel}
      mobileBack={focusedDesktop ? undefined : onNavigateParent}
      mobileBackDisplay="always"
      tools={{ threads: false, ...(serverId === null ? { pinned: false, ...(isDmSidechat ? { members: false } : {}) } : {}) }}
      onRename={parentChannelId ? rename : undefined}
      isPrivate={isPrivate}
      isReadOnly={isReadOnly}
      showLeave={canShowLeaveChannel}
      onLeave={onLeaveChannel ? async () => { await onLeaveChannel(); onNavigateParent() } : undefined}
    />
  )

  return (
    <ChannelMessageSurfaceShell
      {...props}
      {...surfaceFeed}
      subtype="thread"
      forumParentChannelId={parentChannelId ?? undefined}
      rightPanel={rightPanel}
      setRightPanel={setRightPanel}
      openPinned={openPinned}
      onOpenThread={ignoreNestedThread}
      onOpenPanelThread={onOpenChild}
      header={header}
      hero={hero}
      composerAccessoryEnd={parentIsForum && isArchivedForumPost ? (
        <ArchivedForumPostNotice
          serverId={serverId}
          forumChannelId={parentChannelId}
          threadId={channelId}
          openerMessageId={parentMessageId}
          previousTags={forumPostTags}
          canRestore={canRestoreArchivedPost}
        />
      ) : undefined}
      composerPlaceholder={
        isDmSidechat
          ? m.community_channels_thread_composer_placeholder({ name: sidechatBotName })
          : undefined
      }
      autoFocusComposer={breakpoint === "desktop"}
      deferEditorMount={breakpoint !== "unknown" || Boolean(props.embedded)}
      draftKey={`${serverId ?? "dm"}/${channelId}`}
      passContextSheetType
    />
  )
}
