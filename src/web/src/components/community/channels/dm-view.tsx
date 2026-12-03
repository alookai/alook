"use client"

import { Lock, UserPlus } from "@/components/icons/lucide";
import { EmptyState } from "../empty-state"
import { useCanonicalMessagesById } from "@/lib/community-db/projections"
import { MAX_GROUP_DM_MEMBERS, USE_SERVER_DEFAULT, messagePreviewText } from "@alook/shared"
import { normalizeQuotedSelectionText } from "@/lib/community/message-selection-quote"

import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { toast } from "sonner"
import { useBreakpoint } from "@/hooks/use-mobile"
import { DmHeader, DmHeaderSkeleton } from "@/components/community/channels/dm-header"
import { DmLoadingFrame } from "@/components/community/channels/dm-loading-frame"
import { DmRouteErrorFrame } from "@/components/community/channels/dm-route-error-frame"
import { DmHero } from "@/components/community/channels/dm-hero"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import type { RightPanel } from "@/components/community/shell/panel-types"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { GroupDmInviteDialog } from "@/components/community/channels/create-group-dm-dialog"
import { useChannelMembers } from "@/hooks/community/use-channel-members"
import {
  useDissolveGroupDm,
  useRemoveGroupDmMember,
  useRenameGroupDm,
} from "@/hooks/community/use-group-dm-mutations"
import { ME_ROOT } from "@/lib/community/last-me-location"
import { formatGroupDmDisplayName, type GroupDmMemberPreview, type Member } from "@/lib/community/models/people"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { MessageContextSheet } from "@/components/community/messages/message-context-sheet"
import { Composer, ComposerSkeleton, type SendAttachment } from "@/components/community/messages/composer"
import { ConversationSurface } from "./conversation-surface"
import { buildMessageListProps } from "./build-message-list-props"
import type { FileAttachment, ImagePreview, ReplyTarget } from "@/lib/community/models/message"
import type { OpenProfile } from "@/components/community/social/profile-types"
import {
  useUiHandlers,
} from "@/stores/community"
import { useLatestRef } from "@/hooks/community/use-latest-ref"
import { tid } from "@/lib/community/testids"
import { readCommunityProfile } from "@/lib/community/profile-read"
import { makeUserNameResolver } from "@/lib/community/display-name"
import { useDms } from "@/hooks/community/use-dms"
import { useFriends } from "@/hooks/community/use-friends"
import { useDmMessages } from "@/hooks/community/use-messages"
import { useBotPrivateEvents } from "@/hooks/community/use-bot-audit-log"
import { useMessageUnreadCount } from "@/hooks/community/use-message-unread-count"
import { useTimelineReadObserver } from "@/hooks/community/use-read-observer"
import { useConversationActivity } from "@/contexts/view-activity"
import { useChannelRefDirectory } from "@/hooks/community/use-channel-ref-directory"
import { toChannelRefCandidate } from "@/lib/community/channel-ref-extension"
import {
  useAddReactionApi,
  useToggleReactionApi,
  useToggleMark,
  useUnblockUser,
} from "@/hooks/community/mutations"
import { useDmMessageSender } from "@/hooks/community/use-dm-message-sender"
import { useCurrentUser } from "@/contexts/community/current-user"
import {
  communityWsSubscribe,
  communityWsUnsubscribe,
  communityWsSendTyping,
  communityWsEndTyping,
} from "@/hooks/community/use-community-ws"

import { notifLevelDisplay, type NotifLevel } from "@alook/shared"
import { useNotificationSettings } from "@/hooks/community/use-notification-settings"
import { useSetChannelNotif } from "@/hooks/community/mutations"
import { toastApiError } from "@/lib/api/client"
import {
  useCanonicalCommunityProfile, useChannelRosterRows, useRouteChannelProjection,
} from "@/lib/community-db/projections"
import { useNativeSystemNotificationConversationDismissal } from "@/hooks/community/use-native-system-notifications"
import { commitCommunityChannelRoute } from "@/lib/community/last-community-route"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { ConversationResolutionErrorFrame } from "./conversation-resolution-error-frame"
import { useDmSeqContext } from "./use-dm-seq-context"

const ignoreDmThread = () => {}

function resolveDmLoadingOwnership({
  hasDm,
  dmsLoading,
  messagesLoading,
}: {
  hasDm: boolean
  dmsLoading: boolean
  messagesLoading: boolean
}) {
  return {
    fullFramePending: !hasDm && dmsLoading,
    missingPeer: !hasDm && !dmsLoading,
    messageBodyLoading: hasDm && messagesLoading,
  }
}

export function DmView({ dmId, routeCommitted = true, onExitGroupDm }: { dmId: string; routeCommitted?: boolean; onExitGroupDm?: () => void }) {
  const communityRuntime = useCommunityRuntime()
  const sendView = useCommunityViewSource(`dm-send:${dmId}`)
  const bp = useBreakpoint()
  const currentUser = useCurrentUser()
  const metadata = useChannelMetadata(null, dmId)
  const routeChannel = useRouteChannelProjection(dmId)
  const uiHandlers = useUiHandlers()
  const notifications = useNotificationSettings(false)
  const setNotification = useSetChannelNotif()
  const unblockUser = useUnblockUser()

  const dmsQuery = useDms(false, true)
  const dms = dmsQuery.dms
  const dmsLoading = dmsQuery.isLoading
  const { friends, blocked } = useFriends({ enabled: false })
  const access = useChannelRosterRows(dmId, "access")
  const directoryDm = dms.find(candidate => candidate.id === dmId)
  const isGroupDm = routeChannel?.type === "group_dm"
    || metadata.data?.type === "group_dm"
    || directoryDm?.kind === "group_dm"
  const peers = [...new Set(access.filter(row => row.userId !== currentUser.id).map(row => row.userId))]
  const peerId = isGroupDm ? null : (peers.length === 1 ? peers[0] : peers.length === 0 ? directoryDm?.userId ?? null : null)
  const peerProfile = useCanonicalCommunityProfile(peerId)
  const dm = useMemo(() => {
    if (isGroupDm || !peerId) return null
    const known = dms.find(candidate => candidate.id === dmId && candidate.userId === peerId)
    if (known) return known
    const profile = readCommunityProfile(peerProfile ? { ...peerProfile, name: peerProfile.name ?? "Direct message" } : { id: peerId, name: "Direct message" }, peerId)
    return { ...profile, id: dmId, userId: peerId, status: profile.presence, preview: "" }
  }, [dms, dmId, isGroupDm, peerId, peerProfile])

  const [rightPanel, setRightPanel] = useState<RightPanel>(null)
  const [groupInviteOpen, setGroupInviteOpen] = useState(false)
  const renameGroupDm = useRenameGroupDm(dmId)
  const removeGroupDmMember = useRemoveGroupDmMember(dmId)
  const dissolveGroupDm = useDissolveGroupDm(dmId)
  const readDenied = metadata.denied || (!isGroupDm && metadata.denialCode === "blocked")
  const groupMembersQuery = useChannelMembers(dmId, isGroupDm && !readDenied)
  const groupMembers = groupMembersQuery.members
  const groupRawName = routeChannel?.name ?? metadata.data?.name ?? null
  const groupCreatorId = routeChannel?.creatorId ?? metadata.data?.creatorId ?? directoryDm?.creatorId ?? null
  const isGroupCreator = isGroupDm && groupCreatorId === currentUser.id
  const groupMemberPreviews = useMemo<GroupDmMemberPreview[]>(() => {
    if (!isGroupDm) return []
    if (groupMembers.length > 0) {
      return groupMembers.slice(0, 4).map((member) => ({
        id: member.userId,
        name: member.name,
        avatar: member.avatar,
        avatarVersion: member.avatarVersion,
        ...(member.kind ? { kind: member.kind } : {}),
      }))
    }
    return directoryDm?.memberPreviews ?? []
  }, [directoryDm?.memberPreviews, groupMembers, isGroupDm])
  const groupMemberCount = isGroupDm
    ? (groupMembers.length > 0 ? groupMembers.length : (directoryDm?.memberCount ?? routeChannel?.memberCount ?? groupMemberPreviews.length))
    : 0
  const groupExistingMemberIds = useMemo(
    () => new Set(groupMembers.length > 0 ? groupMembers.map((member) => member.userId) : groupMemberPreviews.map((member) => member.id)),
    [groupMemberPreviews, groupMembers],
  )
  const composerMembers = useMemo<Member[]>(() => {
    if (!isGroupDm) return []
    const nameById = new Map(groupMembers.map((member) => [member.userId, member.name]))
    return groupMembers.map((member) => {
      const inviterName = member.addedBy && member.addedBy !== member.userId ? nameById.get(member.addedBy) : undefined
      return {
        id: member.id,
        userId: member.userId,
        name: member.name,
        discriminator: member.discriminator,
        avatar: member.avatar,
        avatarVersion: member.avatarVersion,
        status: member.status,
        sub: inviterName ? `Invited by ${inviterName}` : "",
        role: "member",
        source: member.source,
        isCreator: member.isCreator,
        ...(member.kind ? { kind: member.kind } : {}),
      }
    })
  }, [groupMembers, isGroupDm])
  const isLastHumanGroupCreator = isGroupCreator
    && !groupMembersQuery.loading
    && groupMembers.length > 0
    && groupMembers.filter((member) => member.userId !== currentUser.id && member.kind !== "bot").length === 0
  const groupFull = groupMemberCount >= MAX_GROUP_DM_MEMBERS

  const displayName = isGroupDm
    ? formatGroupDmDisplayName(groupRawName, groupMemberPreviews)
    : (dm?.name ?? "Direct message")
  const titleState = isGroupDm
    ? "ready"
    : directoryDm?.userId === peerId || peerProfile?.name != null ? "ready"
      : dmsQuery.isError || dmsQuery.isSuccess ? "unavailable" : "pending"
  const dmBlocked = !isGroupDm && !!peerId && blocked.some((b) => (b.userId ?? b.id) === peerId)
  const historyAllowed = !dmBlocked && metadata.canRead

  const dmFeed = useDmMessages(dmId, {
    enabled: !dmBlocked && !metadata.revoked && !metadata.denied,
    viewerUserId: currentUser.id,
  })
  const {
    messages: fetchedMessages,
    isLoading: messagesLoading,
    historyStartKnown,
    hasMoreNewer: hasMoreNewerMessages,
    jumpToPresent,
    newBoundary,
    latestSeq,
    isPending: messagesPending,
    isError: messagesError,
    isFetching: messagesFetching,
    refetch: refetchMessages,
    navigationBlocked,
    readSnapshot,
    readSnapshotFetching,
    initialDisplayReady,
    initialLoadError,
    retryInitialLoad,
    retryingInitialLoad,
  } = dmFeed
  const conversationActive = useConversationActivity()
  const sendAllowed = historyAllowed && (isGroupDm || !!peerId) && !navigationBlocked
  const messages = useMemo(() => historyAllowed ? fetchedMessages : [], [fetchedMessages, historyAllowed])
  const ownedBotId = historyAllowed
    && peerId
    && peerProfile?.kind === "bot"
    && (peerProfile.ownedByViewer === true || peerProfile.ownerUserId === currentUser.id)
    ? peerId
    : null
  const privateEvents = useBotPrivateEvents(ownedBotId, conversationActive)


  const [contextSheetId, setContextSheetId] = useAtom(useCreateAtom<string | null>(null))
  const [contextSheetSeq, setContextSheetSeq] = useAtom(useCreateAtom<number | null>(null))
  const jumpToSeq = useCallback((seq: number | null) => { setContextSheetId(null); setContextSheetSeq(seq) }, [setContextSheetSeq, setContextSheetId])
  useEffect(() => { setContextSheetId(null) }, [dmId, setContextSheetId])
  useDmSeqContext({ dmId, historyAllowed,
    navigationAllowed: routeCommitted && !navigationBlocked,
    setContextSeq: jumpToSeq,
  })
  // DM composer has no "current server" — flatten every member server's
  // channels into one cross-server candidate list so a `/`-ref can be
  // dropped into a DM (see plan community-channel-ref.md §6).
  const [channelRefDirectoryEnabled, setChannelRefDirectoryEnabled] = useAtom(useCreateAtom(false))
  const {
    directory: channelRefDirectory,
    isResolved: channelRefDirectoryResolved,
    isLoading: channelRefDirectoryLoading,
    isError: channelRefDirectoryError,
    refetch: refetchChannelRefDirectory,
  } = useChannelRefDirectory(channelRefDirectoryEnabled)
  const channelRefCandidates = useMemo(
    () =>
      channelRefDirectory.flatMap((s) =>
        s.channels.map((ch) => toChannelRefCandidate(s, ch)),
      ),
    [channelRefDirectory],
  )
  const channelRefCandidateSource = useMemo(() => ({
    loading: !channelRefDirectoryResolved && (
      !channelRefDirectoryEnabled || channelRefDirectoryLoading
    ),
    failed: channelRefDirectoryError,
  }), [
    channelRefDirectoryEnabled,
    channelRefDirectoryError,
    channelRefDirectoryLoading,
    channelRefDirectoryResolved,
  ])
  const handleChannelRefIntent = useCallback(() => {
    if (!channelRefDirectoryEnabled) {
      setChannelRefDirectoryEnabled(true)
      return
    }
    if (channelRefDirectoryError) void refetchChannelRefDirectory()
  }, [channelRefDirectoryEnabled, channelRefDirectoryError, refetchChannelRefDirectory, setChannelRefDirectoryEnabled])
  const newDividerBefore = newBoundary?.target?.id

  // Scroll root of the message list — needed so `useTimelineReadObserver`'s
  // IntersectionObserver measures against the correct viewport rather
  // than the page viewport. Set once by `MessageList` via `onScrollRoot`.
  const [scrollRootEl, setScrollRootEl] = useState<HTMLDivElement | null>(null)
  const readActive = routeCommitted && conversationActive
  const catchUpReadObserver = useCallback(() => refetchMessages(), [refetchMessages])
  useTimelineReadObserver({
    channelId: readActive ? dmId : null,
    messages,
    scrollRootEl,
    snapshotStatus: readSnapshotFetching
      ? "pending"
      : readSnapshot
        ? "ready"
        : "error",
    feedStatus: messagesPending
      ? "pending"
      : messagesError
        ? "error"
        : "ready",
    tailAttached: !hasMoreNewerMessages,
    confirmedSeq: readSnapshot?.lastReadSeq ?? 0,
    catchUp: catchUpReadObserver,
  })

  const unreadCount = useMessageUnreadCount({ channelId: dmId, viewerUserId: currentUser.id, messages,
    entryReadSeq: readSnapshot?.lastReadSeq, latestSeq, historyStartKnown,
    hasMoreNewer: hasMoreNewerMessages, ready: historyAllowed && !!readSnapshot && !readSnapshotFetching && !messagesPending && !messagesError,
  })

  const typingScope = `dm:${dmId}`
  const { accept: acceptDmMessage, retry: retryDmMessage } = useDmMessageSender()
  const toggleReaction = useToggleReactionApi()
  const addReaction = useAddReactionApi()
  const toggleMark = useToggleMark()

  const goBack = useCallback(() => { uiHandlers.goBackMobile?.() }, [uiHandlers])

  // Jump to a message by seq within THIS DM — invoked by a same-DM message-ref
  // pill via the `jumpToSeq` UI-handler. The DM view has no in-place scroll
  // target prop (unlike the channel page), so always open the context sheet,
  // which resolves seq→id and shows the message with surrounding context.
  useEffect(() => {
    communityRuntime.ui.actions.registerUiHandlers({ jumpToSeq })
    return () => communityRuntime.ui.actions.registerUiHandlers({ jumpToSeq: undefined })
  }, [communityRuntime, jumpToSeq])

  useEffect(() => {
    communityRuntime.ui.actions.setCurrentChannelId(dmId)
    communityWsSubscribe(communityRuntime, { dmConversationId: dmId })
    return () => {
      communityRuntime.ui.actions.setCurrentChannelId(null)
      communityWsUnsubscribe(communityRuntime)
    }
  }, [communityRuntime, dmId])

  const [replyIntent, setReplyTo] = useAtom(useCreateAtom<ReplyTarget | null>(null))
  const replyIds = useMemo(() => replyIntent ? [replyIntent.id] : [], [replyIntent])
  const replyResources = useCanonicalMessagesById(replyIds)
  const replyMessage = replyIntent ? replyResources?.get(replyIntent.id) : undefined
  const replyTo = useMemo(() => replyIntent && replyMessage ? { ...replyIntent, text: messagePreviewText(replyMessage) } : replyIntent, [replyIntent, replyMessage])
  const [localSubmitVersion, setLocalSubmitVersion] = useAtom(useCreateAtom(0))

  useEffect(() => {
    setReplyTo(null)
  }, [communityRuntime, dmId, setReplyTo])


  const openProfile = useCallback<OpenProfile>((name, e, discriminator, userId) => {
    uiHandlers.openProfile?.(name, e, discriminator, userId)
  }, [uiHandlers])

  const openContextId = useCallback((id: string) => {
    setContextSheetSeq(null)
    setContextSheetId(id)
  }, [setContextSheetId, setContextSheetSeq])

  // A DM contains only two participants, and the friends-based resolver
  // covers neither reliably: the viewer is never in their own friends list,
  // and the counterpart is only there if they're actually a friend. Resolve
  // those two ids explicitly (self → current user, counterpart → the DM's
  // display name) before delegating to friends, so reactions (whose reactor
  // is most often the viewer) never fall through to "Unknown member". Shared
  // by both `typingUsers` and the `resolveUserName` prop so the two paths
  // can't drift.
  const resolveUserName = useMemo(() => {
    const fromFriends = makeUserNameResolver(friends)
    const fromGroup = new Map<string, string>()
    for (const member of groupMembers) fromGroup.set(member.userId, member.name)
    for (const preview of groupMemberPreviews) {
      if (!fromGroup.has(preview.id)) fromGroup.set(preview.id, preview.name)
    }
    return (userId: string) => {
      if (userId === currentUser.id) return currentUser.name
      if (dm && userId === dm.userId) return dm.name
      return fromGroup.get(userId) ?? fromFriends(userId)
    }
  }, [friends, groupMembers, groupMemberPreviews, currentUser.id, currentUser.name, dm])

  const messagesRef = useLatestRef(messages)
  const sendAllowedRef = useLatestRef(sendAllowed)

  const messageActions = useMemo(() => ({
    onToggleReaction: (id: string, emoji: string) =>
      toggleReaction({ dmId, messageId: id, emoji, userId: currentUser.id }),
    onReact: (id: string, emoji: string) =>
      addReaction({ dmId, messageId: id, emoji, userId: currentUser.id }),
    onReply: (id: string) => {
      const m = messagesRef.current.find((x) => x.id === id)
      if (m) {
        setReplyTo({
          id: m.id,
          ...(m.authorId ? { authorId: m.authorId } : {}),
          authorName: m.authorName ?? "",
          text: messagePreviewText(m),
        })
      }
    },
    onQuote: (id: string, quotedText: string) => {
      const m = messagesRef.current.find((x) => x.id === id)
      const normalized = normalizeQuotedSelectionText(quotedText)
      if (m && !m.failed && normalized) {
        setReplyTo({
          id: m.id,
          ...(m.authorId ? { authorId: m.authorId } : {}),
          authorName: m.authorName ?? "",
          text: messagePreviewText(m),
          quotedText: normalized,
        })
      }
    },
    onCopy: (id: string, selectedText?: string) => {
      const m = messagesRef.current.find((x) => x.id === id)
      const content = m ? (selectedText ?? m.content ?? "") : ""
      if (content) { void navigator.clipboard?.writeText(content); toast("Copied to clipboard") }
    },
    // A DM is a channel (type='dm'), so its id IS the mark route's channelId.
    onMark: (id: string) => toggleMark(dmId, id),
    onRetry: (id: string) => {
      if (!sendAllowedRef.current) return
      const m = messagesRef.current.find((x) => x.id === id)
      if (!m?.clientNonce) return
      const assertActive = sendView.capture()
      void retryDmMessage(dmId, m.clientNonce, assertActive)
    },
    onDismiss: (id: string) => {
      const m = messagesRef.current.find((x) => x.id === id)
      if (!m?.clientNonce) return
      communityRuntime.messageStream.actions.dispatch(
        { kind: "dm", id: dmId },
        { type: "dismissFailed", nonce: m.clientNonce },
      )
    },
    onPreviewImage: (image: ImagePreview) => {
      uiHandlers.previewImage?.(image)
    },
    onPreviewAttachment: (attachment: FileAttachment) => {
      uiHandlers.previewAttachment?.(attachment)
    },
  }), [toggleReaction, dmId, currentUser.id, addReaction, messagesRef, setReplyTo, toggleMark, sendAllowedRef, retryDmMessage, sendView, communityRuntime.messageStream.actions, uiHandlers])

  const sendDmDecisionReply = useCallback(async (
    messageId: string,
    content: string,
    nonce: string,
  ): Promise<{ replyToId: string | null; queued?: boolean }> => {
    if (!sendAllowed) throw new Error("You cannot send messages in this conversation")
    const assertActive = sendView.capture()
    const target = messages.find((m) => m.id === messageId)
    const receipt = acceptDmMessage({
      assertActive,
      dmId,
      content,
      nonce,
      replyTo: {
        id: messageId,
        ...(target?.authorId ? { authorId: target.authorId } : {}),
        authorName: target?.authorName ?? "",
        text: target ? messagePreviewText(target) : "",
      },
      author: {
        id: currentUser.id,
        name: currentUser.name,
        avatar: currentUser.avatar,
      },
    })
    if (!receipt.accepted) {
      throw new Error("Could not send answer — try again.")
    }
    if (hasMoreNewerMessages) jumpToPresent()
    setLocalSubmitVersion((version) => version + 1)
    communityWsEndTyping(communityRuntime, { channelId: dmId })
    return { replyToId: messageId, queued: true }
  }, [acceptDmMessage, communityRuntime, currentUser.avatar, currentUser.id, currentUser.name, dmId, hasMoreNewerMessages, jumpToPresent, messages, sendAllowed, sendView, setLocalSubmitVersion])

  // DM endpoint ignores mentionType. Replies are supported — the backend
  // persists replyToId for DMs too.
  const acceptDmSend = (markdown: string, attachments?: SendAttachment[]): boolean => {
    if (!sendAllowed) return false
    const assertActive = sendView.capture()
    const receipt = acceptDmMessage({
      assertActive,
      dmId,
      content: markdown,
      replyTo: replyTo ?? undefined,
      attachments,
      author: {
        id: currentUser.id,
        name: currentUser.name,
        avatar: currentUser.avatar,
      },
    })
    if (!receipt.accepted) return false
    if (hasMoreNewerMessages) jumpToPresent()
    setLocalSubmitVersion((version) => version + 1)

    communityWsEndTyping(communityRuntime, { channelId: dmId })
    setReplyTo(null)
    return true
  }

  const handleTyping = useCallback(() => {
    if (sendAllowedRef.current) communityWsSendTyping(communityRuntime, { channelId: dmId })
  }, [communityRuntime, dmId, sendAllowedRef])

  const loadingOwnership = resolveDmLoadingOwnership({
    hasDm: isGroupDm ? Boolean(directoryDm || routeChannel) : !!dm,
    dmsLoading,
    messagesLoading,
  })
  const routeReady = historyAllowed && !navigationBlocked
  useEffect(() => {
    if (!routeCommitted || !routeReady) return
    commitCommunityChannelRoute(currentUser.id, null, dmId)
  }, [currentUser.id, dmId, routeCommitted, routeReady])
  useNativeSystemNotificationConversationDismissal(currentUser.id, {
    kind: "dm",
    channelId: dmId,
  }, routeCommitted && routeReady)

  const hasDisplayableCache = historyAllowed && (messages.length > 0 || initialDisplayReady)
  if (!dm && !hasDisplayableCache && !metadata.revoked && !metadata.denied && !dmBlocked && navigationBlocked && !initialLoadError && metadata.status !== "retryable-error" && !isGroupDm) {
    return <DmLoadingFrame reserveBackSlot />
  }

  if (!readDenied && !isGroupDm) {
    if (!historyAllowed && loadingOwnership.fullFramePending) {
      return <DmLoadingFrame reserveBackSlot />
    }

    if (!historyAllowed && (loadingOwnership.missingPeer || !dm)) {
      return <DmRouteErrorFrame onRetry={() => { void dmsQuery.refetch({ cancelRefetch: false }) }}
        retrying={dmsQuery.isFetching} reserveBackSlot />
    }
  }

  const bodyOverride = dmBlocked
    ? null
    : readDenied
      ? <div role="alert" className="flex min-h-0 flex-1 flex-col p-4"><EmptyState icon={Lock} label="You can no longer read this conversation." /></div>
      : metadata.status === "retryable-error"
        ? <ConversationResolutionErrorFrame as="div" onRetry={metadata.retry} retrying={metadata.retrying} />
        : !historyAllowed && initialLoadError
          ? <ConversationResolutionErrorFrame as="div" onRetry={retryInitialLoad} retrying={retryingInitialLoad} />
          : undefined

  return (
    <ConversationSurface
      channelId={dmId}
      subtype="dm"
      header={isGroupDm ? (
        <ChannelHeader
          channel={displayName}
          kind="text"
          leadingIcon={<GroupDmAvatar members={groupMemberPreviews} size={24} />}
          badge={(
            <span
              data-testid={tid.groupDmHeaderCount}
              className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground"
            >
              {groupMemberCount} / {MAX_GROUP_DM_MEMBERS}
            </span>
          )}
          rightPanel={rightPanel}
          onToggle={(panel) => setRightPanel((prev) => (prev === panel ? null : panel))}
          tools={{ threads: false, pinned: false, members: true }}
          mobileBack={goBack}
          noServerDefaultNotif
          notifLevel={(notifications.channel[dmId] ?? notifLevelDisplay("all")) as NotifLevel}
          onSetNotifLevel={(level) => {
            if (level === USE_SERVER_DEFAULT) return
            setNotification.mutate({ channelId: dmId, level }, {
              onError: (error) => toastApiError(error, "Failed to update notification level"),
            })
          }}
          allowFreeformRename
          renameValue={groupRawName ?? ""}
          renameTitle="Rename Group"
          onRename={isGroupCreator ? async (nextName) => {
            try {
              await renameGroupDm.mutateAsync(nextName || null)
            } catch (error) {
              toastApiError(error, "Failed to rename group")
              throw error
            }
          } : undefined}
          extraActions={historyAllowed ? (
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid={tid.groupDmHeaderInvite}
              tooltip={groupFull ? `Group is full (${MAX_GROUP_DM_MEMBERS} / ${MAX_GROUP_DM_MEMBERS})` : "Invite members"}
              disabled={groupFull}
              className="text-muted-foreground hover:text-foreground"
              onClick={() => setGroupInviteOpen(true)}
            >
              <UserPlus className="size-4" />
            </IconButton>
          ) : undefined}
          onLeave={!isLastHumanGroupCreator ? async () => {
            try {
              await removeGroupDmMember.mutateAsync({ userId: currentUser.id, isSelf: true })
              toast("Left the group chat.")
              if (onExitGroupDm) onExitGroupDm()
              else uiHandlers.navigatePath?.(ME_ROOT)
            } catch (error) {
              toastApiError(error, "Failed to leave group")
              throw error
            }
          } : undefined}
          leaveDescription={isGroupCreator
            ? "Ownership will automatically transfer to the earliest active human member. You'll lose access until invited back."
            : "You'll lose access until invited back."}
          leaveDisabledReason={isLastHumanGroupCreator
            ? "You're the last human member — dissolve the group instead."
            : undefined}
          onDissolve={isGroupCreator ? async () => {
            try {
              await dissolveGroupDm.mutateAsync()
              toast("Group chat dissolved.")
              if (onExitGroupDm) onExitGroupDm()
              else uiHandlers.navigatePath?.(ME_ROOT)
            } catch (error) {
              toastApiError(error, "Failed to dissolve group")
              throw error
            }
          } : undefined}
        />
      ) : dm ? <DmHeader
        dm={dm}
        titleState={titleState}
        onBack={goBack}
        onRetryIdentity={!peerProfile?.name ? () => { void dmsQuery.refetch({ cancelRefetch: false }) } : undefined}
        retryingIdentity={dmsQuery.isFetching}
        notifLevel={(notifications.channel[dmId] ?? notifLevelDisplay("all")) as NotifLevel}
        onSetNotifLevel={(level) => setNotification.mutate({ channelId: dmId, level }, {
          onError: (error) => toastApiError(error, "Failed to update notification level"),
        })}
      /> : <DmHeaderSkeleton titleState={titleState === "unavailable" ? "unavailable" : "pending"} onBack={goBack} onRetryIdentity={() => { void dmsQuery.refetch({ cancelRefetch: false }) }} retryingIdentity={dmsQuery.isFetching} />}
      bodyOverride={bodyOverride}
      messageListProps={bodyOverride === undefined ? {
        ...buildMessageListProps(dmFeed),
        onOpenContextId: openContextId,
        variant: "dm",
        channel: displayName,
        messages,
        privateEvents: privateEvents.length > 0 ? privateEvents : undefined,
        loading: !historyAllowed || loadingOwnership.messageBodyLoading,
        retryingInitialLoad: retryingInitialLoad || messagesFetching,
        newDividerBefore,
        onOpenThread: ignoreDmThread,
        onToggleReaction: dmBlocked ? undefined : messageActions.onToggleReaction,
        onReact: dmBlocked ? undefined : messageActions.onReact,
        onReply: dmBlocked ? undefined : messageActions.onReply,
        onQuote: dmBlocked || !sendAllowed ? undefined : messageActions.onQuote,
        onSubmitDecisionCard: sendAllowed ? sendDmDecisionReply : undefined,
        onCopy: messageActions.onCopy,
        onMark: dmBlocked ? undefined : messageActions.onMark,
        onRetry: sendAllowed ? messageActions.onRetry : undefined,
        onDismiss: dmBlocked ? undefined : messageActions.onDismiss,
        onPreviewImage: messageActions.onPreviewImage,
        onPreviewAttachment: messageActions.onPreviewAttachment,
        onOpenProfile: openProfile,
        resolveUserName,
        onScrollRoot: setScrollRootEl,
        viewerUserId: currentUser.id,
        active: routeCommitted,
        positioningActive: true,
        localSubmitVersion,
        unreadCount,
        typingScope,
        hero: isGroupDm ? (
          <div className="mb-4 flex flex-col items-start gap-2.5">
            <GroupDmAvatar members={groupMemberPreviews} size={56} />
            <div>
              <h2 className="font-heading text-2xl font-medium tracking-tight text-foreground">{displayName}</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Temporary group chat · {groupMemberCount} / {MAX_GROUP_DM_MEMBERS} members.
              </p>
            </div>
          </div>
        ) : dm ? <DmHero dm={dm} onOpenProfile={openProfile} /> : <>
          <Skeleton className="mb-3 size-16 rounded-full" />
          <Skeleton className="h-8 w-48 rounded" />
          <Skeleton className="mt-1 h-5 w-72 max-w-full rounded" />
        </>,
      } : undefined}
      footerProps={{
        "data-onboarding-target": "dm-composer",
        "data-onboarding-name": displayName,
      }}
      footer={dmBlocked ? (
        <div
          data-testid={tid.dmBlockedNotice}
          className="flex min-h-15 flex-wrap items-center justify-center gap-3 border-t border-border/40 px-4 text-sm text-muted-foreground"
        >
          <span>{titleState === "ready" ? `You blocked ${displayName}.` : "You blocked this user."}</span>
          {peerId ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-11 sm:h-8"
              disabled={unblockUser.isPending}
              onClick={() => unblockUser.mutate(
                { userId: peerId },
                { onError: (error) => toastApiError(error, "Couldn't unblock this user") },
              )}
            >
              {unblockUser.isPending ? "Unblocking…" : "Unblock"}
            </Button>
          ) : null}
        </div>
      ) : readDenied ? null : !sendAllowed ? <ComposerSkeleton /> : (
        <Composer
          sendContract="accepted"
          channel={displayName}
          channelType={metadata.data?.type}
          context={isGroupDm ? "channel" : "dm"}
          members={composerMembers}
          channelRefCandidates={channelRefCandidates}
          channelRefCandidateSource={channelRefCandidateSource}
          onChannelRefIntent={handleChannelRefIntent}
          onAcceptSend={acceptDmSend}
          onTyping={handleTyping}
          replyingTo={replyTo ?? undefined}
          onCancelReply={() => setReplyTo(null)}
          autoFocus={bp === "desktop"}
          draftKey={`dm/${dmId}`}
        />
      )}
      sidePanel={isGroupDm ? (
        <CommunityPanel
          open={rightPanel !== null}
          onOpenChange={(open) => { if (!open) setRightPanel(null) }}
          kind={rightPanel}
          members={composerMembers}
          memberScopeId={`group-dm:${dmId}`}
          membersLoading={groupMembersQuery.loading}
          membersKnown={groupMembers.length > 0}
          membersFailed={groupMembersQuery.failed}
          onRetryMembers={() => { void groupMembersQuery.refetch({ cancelRefetch: false }) }}
          onAddMember={historyAllowed && !groupFull ? () => setGroupInviteOpen(true) : undefined}
          manageContext={{
            viewerUserId: currentUser.id,
            viewerIsCreator: isGroupCreator,
            unitLabel: displayName,
            unitKind: "channel",
            onLeave: async () => {
              await removeGroupDmMember.mutateAsync({ userId: currentUser.id, isSelf: true })
              toast("Left the group chat.")
              if (onExitGroupDm) onExitGroupDm()
              else uiHandlers.navigatePath?.(ME_ROOT)
            },
            onRemove: async (userId) => {
              await removeGroupDmMember.mutateAsync({ userId, isSelf: false })
            },
          }}
          pinned={[]}
          threads={[]}
          onOpenThread={ignoreDmThread}
          onOpenProfile={openProfile}
        />
      ) : undefined}
      dialogs={(
        <>
          {isGroupDm && groupInviteOpen && (
            <GroupDmInviteDialog
              channelId={dmId}
              open={groupInviteOpen}
              onOpenChange={setGroupInviteOpen}
              existingMemberIds={groupExistingMemberIds}
              currentMemberCount={groupMemberCount}
            />
          )}
          {historyAllowed && <MessageContextSheet
            open={contextSheetSeq !== null || contextSheetId !== null}
            onOpenChange={(v) => { if (!v) { setContextSheetSeq(null); setContextSheetId(null) } }}
            channelId={dmId}
            targetSeq={contextSheetSeq}
            targetMessageId={contextSheetId ?? undefined}
            type="dm"
            onOpenProfile={openProfile}
            resolveUserName={resolveUserName}
            onReply={dmBlocked ? undefined : (target) => {
              setReplyTo(target)
              setContextSheetSeq(null)
              setContextSheetId(null)
            }}
          />}
        </>
      )}
    />
  )
}
