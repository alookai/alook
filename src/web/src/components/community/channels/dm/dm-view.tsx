"use client"

import * as i18n from "#paraglide/messages"
import { Lock } from "@/components/icons/lucide";
import { EmptyState } from "../../empty-state"
import { useCanonicalMessagesById } from "@/lib/community-db/projections"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useQueryClient } from "@tanstack/react-query"
import { useCommunityApplicationLocation } from "@/hooks/community/use-community-application-location"
import { parsePositiveSeqParam } from "@/lib/community/messages/messages"
import { deriveThreadName, messagePreviewText, type MentionType } from "@alook/shared"
import { dmHref, normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import {
  buildTextSelectionQuote,
  formatQuoteSourceRef,
  type BlockQuotePayload,
  type QuoteChipJumpTarget,
} from "@/lib/community/messages/message-selection-quote"

import { failAnalyticsTimer, startAnalyticsTimer } from "@/lib/analytics-foundation"
import { trackEmptyStateCtaClick } from "@/hooks/community/use-empty-state-telemetry"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCallback, useContext, useEffect, useMemo, useState } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { toast } from "sonner"
import { copyTextWithFeedback } from "@/lib/clipboard"
import { isAbortError } from "@/lib/errors"
import { useBreakpoint } from "@/hooks/use-mobile"
import { DmHeader, DmHeaderSkeleton } from "@/components/community/channels/dm/dm-header"
import { DmRouteErrorFrame } from "@/components/community/channels/dm/dm-route-error-frame"
import { DmHero } from "@/components/community/channels/dm/dm-hero"
import { GroupDmHeader, GroupDmHero, GroupDmSidePanel } from "@/components/community/channels/dm/group-dm-chrome"
import { useGroupDmView } from "@/components/community/channels/dm/use-group-dm-view"
import { GroupDmInviteDialog } from "@/components/community/channels/dm/create-group-dm-dialog"
import { DmMentionGroupDialog } from "@/components/community/channels/dm/dm-mention-group-dialog"
import { useDmMentionGroup } from "@/components/community/channels/dm/use-dm-mention-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { LazyMessageContextSheet as MessageContextSheet } from "@/components/community/messages/message-context-sheet-lazy"
import { MessagePaneNavigationProvider } from "@/components/community/messages/message-pane-navigation"
import {
  Composer, ComposerSkeleton, type ComposerHandle, type SendAttachment,
} from "@/components/community/messages/composer/composer"
import { useAuthorMentionInsertion } from "@/components/community/messages/use-author-mention-insertion"
import type { ComposerSendMeta } from "@/components/community/messages/composer/composer-types"
import { ConversationSurface } from "../conversation-surface"
import { buildMessageListProps } from "../build-message-list-props"
import type { FileAttachment, ImagePreview, ReplyTarget } from "@/lib/community/models/message"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { useUiHandlers } from "@/stores/community"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { tid } from "@/lib/community/testids"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { makeUserNameResolver } from "@/lib/community/social/display-name"
import { useDms } from "@/hooks/community/use-dms"
import { useFriends } from "@/hooks/community/use-friends"
import { useDmMessages } from "@/hooks/community/use-messages"
import { useBotPrivateEvents } from "@/hooks/community/use-bot-audit-log"
import { useMessageUnreadCount } from "@/hooks/community/use-message-unread-count"
import { useTimelineReadObserver } from "@/hooks/community/use-read-observer"
import { useConversationActivity } from "@/contexts/view-activity"
import { useCrossServerChannelRefCandidates } from "@/hooks/community/use-channel-ref-directory"
import { orderMembersByRecentSpeakers } from "@/lib/community/messages/composer-candidate-helpers"
import {
  useAddReactionApi, useCreateThread, useDeleteMessage, useSetChannelNotif,
  useToggleMark, useToggleReactionApi, useUnblockUser,
} from "@/hooks/community/mutations"
import { useSecondaryDmChannelClaim } from "@/hooks/community/use-group-dm-thread-route"
import { useDmMessageSender } from "@/hooks/community/use-dm-message-sender"
import { useCurrentUser } from "@/contexts/community/current-user"
import {
  communityWsEndTyping, communityWsSendTyping, communityWsSubscribe, communityWsUnsubscribe,
} from "@/hooks/community/use-community-ws"
import { notifLevelDisplay, type NotifLevel } from "@alook/shared"
import { useNotificationSettings } from "@/hooks/community/use-notification-settings"
import { toastApiError } from "@/lib/api/client"
import {
  useCanonicalCommunityProfile, useChannelRosterRows, useRouteChannelProjection,
} from "@/lib/community-db/projections"
import { useNativeSystemNotificationConversationDismissal } from "@/hooks/community/use-native-system-notifications"
import { commitCommunityChannelRoute } from "@/lib/community/navigation/last-community-route"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { ConversationResolutionErrorFrame } from "../conversation-resolution-error-frame"
import { useReportSkeletonVisibility } from "@/hooks/use-pending-skeleton-host"
import { useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { useDmSeqContext } from "./use-dm-seq-context"

function useDmAnchorSeq(dmId: string, routeCommitted: boolean, embedded: boolean): number | null {
  const { pathname, searchParams } = useCommunityApplicationLocation()
  const routeFrame = useContext(CommunityRouteContext)
  const desktopTabs = useOptionalDesktopTabActions()
  const routeKey = dmHref(dmId)
  const routeMatchesDm = !embedded && pathname === routeKey
  const matchingIntent = !embedded
    && routeFrame?.navigation.entryIntent
    && normalizeCommunityHref(routeFrame.navigation.entryIntent.href).pathname === routeKey
    ? routeFrame.navigation.entryIntent
    : null
  const entryIntent = matchingIntent?.resume === true ? null : matchingIntent
  const intentAnchorSeq = entryIntent
    ? (parsePositiveSeqParam(new URLSearchParams(normalizeCommunityHref(entryIntent.href).search).get("seq")) ?? null)
    : undefined
  const routeAnchorSeq = routeMatchesDm
    ? (parsePositiveSeqParam(searchParams?.get("seq") ?? null) ?? null)
    : null
  const silentTabAnchorSeq = routeMatchesDm
    && routeAnchorSeq === null
    && (intentAnchorSeq === undefined || intentAnchorSeq === null)
    ? (desktopTabs?.peekSilentRestoreAnchorSeq(routeKey) ?? null)
    : null
  const effectiveAnchorSeq = intentAnchorSeq ?? routeAnchorSeq ?? silentTabAnchorSeq
  const [captured, setCaptured] = useState({ dmId, anchorSeq: effectiveAnchorSeq, intent: entryIntent })
  if (!routeMatchesDm) {
    if (captured.dmId !== dmId || captured.anchorSeq !== null || captured.intent !== null) {
      setCaptured({ dmId, anchorSeq: null, intent: null })
    }
    return null
  }
  if (captured.dmId !== dmId) {
    setCaptured({ dmId, anchorSeq: effectiveAnchorSeq, intent: entryIntent })
    return effectiveAnchorSeq
  }
  if (effectiveAnchorSeq !== null && (captured.anchorSeq !== effectiveAnchorSeq || captured.intent !== entryIntent)) {
    setCaptured({ dmId, anchorSeq: effectiveAnchorSeq, intent: entryIntent })
    return effectiveAnchorSeq
  }
  const explicitNonSeqIntent = entryIntent !== null
    && entryIntent !== captured.intent
    && intentAnchorSeq === null
    && silentTabAnchorSeq === null
  if (effectiveAnchorSeq === null && (!routeCommitted || explicitNonSeqIntent) && captured.anchorSeq !== null) {
    setCaptured({ dmId, anchorSeq: null, intent: entryIntent })
    return null
  }
  return effectiveAnchorSeq ?? captured.anchorSeq
}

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

export function DmView({ dmId, routeCommitted = true, embedded = false, onOpenThread, onExitGroupDm }: {
  dmId: string
  routeCommitted?: boolean
  embedded?: boolean
  onOpenThread?: (threadId: string) => void
  onExitGroupDm?: () => void
}) {
  const queryClient = useQueryClient()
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
  const friendsQuery = useFriends({ enabled: false })
  const { friends, blocked } = friendsQuery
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
    const fallbackDmName = i18n.community_shell_quick_switcher_dm()
    const profile = readCommunityProfile(
      peerProfile
        ? { ...peerProfile, name: peerProfile.name ?? fallbackDmName }
        : { id: peerId, name: fallbackDmName },
      peerId,
    )
    const peerIsBlocked = blocked.some((b) => (b.userId ?? b.id) === peerId)
    const peerIsFriend = !peerIsBlocked && friends.some((f) => (f.userId ?? f.id) === peerId)
    const peerKind: "bot" | "human" =
      peerProfile?.kind === "bot" && (isViewerOwnedBotProfile(peerProfile, currentUser.id) || peerIsFriend)
        ? "bot"
        : "human"
    return { ...profile, id: dmId, userId: peerId, peerKind, status: profile.presence, preview: "" }
  }, [blocked, currentUser.id, dms, dmId, friends, isGroupDm, peerId, peerProfile])

  const readDenied = metadata.denied || (!isGroupDm && metadata.denialCode === "blocked")
  const group = useGroupDmView({
    dmId,
    isGroupDm,
    readDenied,
    currentUserId: currentUser.id,
    routeChannelName: routeChannel?.name,
    routeChannelCreatorId: routeChannel?.creatorId,
    routeChannelMemberCount: routeChannel?.memberCount,
    metadataName: metadata.data?.name,
    metadataCreatorId: metadata.data?.creatorId,
    directoryDm,
    onExitGroupDm,
    navigatePath: uiHandlers.navigatePath,
  })

  const displayName = isGroupDm
    ? group.displayName
    : (dm?.name ?? i18n.community_shell_quick_switcher_dm())
  const titleState = isGroupDm
    ? "ready"
    : directoryDm?.userId === peerId || peerProfile?.name != null ? "ready"
      : dmsQuery.isError || dmsQuery.isSuccess ? "unavailable" : "pending"
  const dmBlocked = !isGroupDm && !!peerId && blocked.some((b) => (b.userId ?? b.id) === peerId)
  const historyAllowed = !dmBlocked && metadata.canRead
  const desktopTabs = useOptionalDesktopTabActions()
  const anchorSeq = useDmAnchorSeq(dmId, routeCommitted, embedded)

  const dmFeed = useDmMessages(dmId, {
    enabled: !dmBlocked && !metadata.revoked && !metadata.denied,
    viewerUserId: currentUser.id,
    anchorSeq,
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
    entryBoundaryPending,
    initialDisplayReady,
    initialLoadError,
    retryInitialLoad,
    retryingInitialLoad,
  } = dmFeed
  const conversationActive = useConversationActivity()
  const sendAllowed = historyAllowed && (isGroupDm || !!peerId) && !navigationBlocked
  const inputActive = conversationActive && (dmBlocked || !navigationBlocked)
  const messages = useMemo(
    () => !historyAllowed ? [] : isGroupDm ? fetchedMessages : fetchedMessages.filter((m) => m.systemKind !== "thread"),
    [fetchedMessages, historyAllowed, isGroupDm],
  )
  const orderedGroupComposerMembers = useMemo(
    () => (isGroupDm ? orderMembersByRecentSpeakers(group.composerMembers, messages) : group.composerMembers),
    [group.composerMembers, isGroupDm, messages],
  )
  const ownedBotId = historyAllowed
    && peerId
    && isViewerOwnedBotProfile(peerProfile, currentUser.id)
    ? peerId
    : null
  const privateEvents = useBotPrivateEvents(ownedBotId, conversationActive)


  const [scrollTargetId, setScrollTargetId] = useAtom(useCreateAtom<string | null>(null))
  const consumeScrollTarget = useCallback((id: string) => {
    setScrollTargetId((current) => (current === id ? null : current))
  }, [setScrollTargetId])
  const [contextSheetId, setContextSheetId] = useAtom(useCreateAtom<string | null>(null))
  const [contextSheetSeq, setContextSheetSeq] = useAtom(useCreateAtom<number | null>(null))
  const jumpToSeq = useCallback((seq: number | null) => {
    setContextSheetId(null)
    if (seq != null) {
      const loaded = messages.find((message) => message.seq === seq)
      startAnalyticsTimer("anchor.jump", "anchor.jump", {
        surface: "dm",
        target: loaded ? "in_window" : "context_sheet",
      })
      if (loaded) {
        setContextSheetSeq(null)
        setScrollTargetId(loaded.id)
        return
      }
    }
    setContextSheetSeq(seq)
  }, [messages, setContextSheetSeq, setContextSheetId, setScrollTargetId])
  useEffect(() => { setContextSheetId(null); setScrollTargetId(null) }, [dmId, setContextSheetId, setScrollTargetId])
  useDmSeqContext({
    dmId,
    historyAllowed,
    navigationAllowed: routeCommitted && !navigationBlocked,
    setContextSeq: jumpToSeq,
    messages,
    messagesReady: initialDisplayReady || messages.length > 0 || Boolean(messagesError || initialLoadError),
    anchorSeq,
    resolvedAnchorMessageId: dmFeed.resolvedAnchorMessageId,
    targetPositionDataState: dmFeed.targetPositionDataState,
    retryingInitialLoad,
    isLoading: messagesLoading,
    isFetching: messagesFetching,
    isError: messagesError,
    targetLoadError: dmFeed.targetLoadError,
    onScrollToMessageId: setScrollTargetId,
  })
  // DM composer has no "current server" — flatten every member server's
  // channels into one cross-server candidate list so a `/`-ref can be
  // dropped into a DM (see plan community-channel-ref.md §6).
  const {
    channelRefCandidates,
    channelRefCandidateSource,
    onChannelRefIntent: handleChannelRefIntent,
  } = useCrossServerChannelRefCandidates()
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
    snapshotStatus: readSnapshotFetching || entryBoundaryPending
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

  const typingScope = embedded ? `ch:${dmId}` : `dm:${dmId}`
  const { accept: acceptDmMessage, retry: retryDmMessage } = useDmMessageSender()
  const toggleReaction = useToggleReactionApi()
  const addReaction = useAddReactionApi()
  const toggleMark = useToggleMark()
  const { mutateAsync: deleteMessageAsync } = useDeleteMessage()
  const { mutateAsync: createThreadAsync } = useCreateThread()

  const goBack = useCallback(() => { uiHandlers.goBackMobile?.() }, [uiHandlers])

  useSecondaryDmChannelClaim(embedded ? dmId : null, embedded && historyAllowed)

  // Jump to a message by seq within THIS DM — invoked by a same-DM message-ref
  // pill via the `jumpToSeq` UI-handler. The DM view has no in-place scroll
  // target prop (unlike the channel page), so always open the context sheet,
  // which resolves seq→id and shows the message with surrounding context.
  useEffect(() => {
    if (embedded || !conversationActive) return
    communityRuntime.ui.actions.registerUiHandlers({ jumpToSeq })
    return () => communityRuntime.ui.actions.registerUiHandlers({ jumpToSeq: undefined })
  }, [communityRuntime, conversationActive, embedded, jumpToSeq])

  useEffect(() => {
    if (embedded || !conversationActive) return
    communityRuntime.ui.actions.setCurrentChannelId(dmId)
    communityWsSubscribe(communityRuntime, { dmConversationId: dmId })
    return () => {
      communityRuntime.ui.actions.setCurrentChannelId(null)
      communityWsUnsubscribe(communityRuntime)
    }
  }, [communityRuntime, conversationActive, dmId, embedded])

  const [replyIntent, setReplyTo] = useAtom(useCreateAtom<ReplyTarget | null>(null))
  const replyIds = useMemo(() => replyIntent ? [replyIntent.id] : [], [replyIntent])
  const replyResources = useCanonicalMessagesById(replyIds)
  const replyMessage = replyIntent ? replyResources?.get(replyIntent.id) : undefined
  const replyTo = useMemo(() => (
    replyIntent && replyMessage
      ? {
          ...replyIntent,
          ...(replyMessage.seq != null ? { seq: replyMessage.seq } : {}),
          text: messagePreviewText(replyMessage),
        }
      : replyIntent
  ), [replyIntent, replyMessage])
  const [localSubmitVersion, setLocalSubmitVersion] = useAtom(useCreateAtom(0))

  useEffect(() => {
    setReplyTo(null)
  }, [communityRuntime, dmId, setReplyTo])

  const openProfile = useCallback<OpenProfile>((name, e, discriminator, userId) => {
    uiHandlers.openProfile?.(name, e, discriminator, userId)
  }, [uiHandlers])
  const openHeroProfile = useCallback<OpenProfile>((name, e, discriminator, userId) => {
    if (!embedded && messages.length === 0) {
      trackEmptyStateCtaClick("dm_hero", "dm_empty", "open_profile")
    }
    openProfile(name, e, discriminator, userId)
  }, [embedded, messages.length, openProfile])

  const openContextId = useCallback((id: string) => {
    const row = getCommunityDbRegistry(queryClient)?.collections.messages.get(id)
    if (row?.channelId === dmId && row.seq != null) {
      setContextSheetId(null)
      setContextSheetSeq(row.seq)
      return
    }
    setContextSheetSeq(null)
    setContextSheetId(id)
  }, [dmId, queryClient, setContextSheetId, setContextSheetSeq])

  // A DM contains only two participants, and the friends-based resolver
  // covers neither reliably: the viewer is never in their own friends list,
  // and the counterpart is only there if they're actually a friend. Resolve
  // those two ids explicitly (self → current user, counterpart → the DM's
  // display name) before delegating to friends, so reactions (whose reactor
  // is most often the viewer) never fall through to "Unknown member". Shared
  // by both `typingUsers` and the `resolveUserName` prop so the two paths
  // can't drift.
  const resolveGroupMemberName = group.resolveMemberName
  const resolveUserName = useMemo(() => {
    const fromFriends = makeUserNameResolver(friends)
    return (userId: string) => {
      if (userId === currentUser.id) return currentUser.name
      if (dm && userId === dm.userId) return dm.name
      return resolveGroupMemberName(userId) ?? fromFriends(userId)
    }
  }, [friends, resolveGroupMemberName, currentUser.id, currentUser.name, dm])

  const resolveFallbackAuthorProfile = useCallback(
    (authorId: string) => getCommunityDbRegistry(queryClient)?.collections.profiles.get(authorId),
    [queryClient],
  )
  const {
    composerRef,
    resolveAuthorMentionText,
    insertMentionText,
  } = useAuthorMentionInsertion({
    members: isGroupDm ? group.composerMembers : [],
    viewerUserId: currentUser.id,
    resolveFallbackProfile: isGroupDm ? resolveFallbackAuthorProfile : undefined,
  })
  const insertComposerQuote = useCallback((quote: Parameters<ComposerHandle["insertQuote"]>[0]) => {
    composerRef.current?.insertQuote(quote)
  }, [composerRef])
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
          ...(m.seq != null ? { seq: m.seq } : {}),
          ...(m.authorId ? { authorId: m.authorId } : {}),
          authorName: m.authorName ?? "",
          text: messagePreviewText(m),
        })
      }
    },
    onQuote: (id: string, quotedText: string) => {
      const m = messagesRef.current.find((x) => x.id === id)
      if (!m || m.failed) return
      const sourceRef = formatQuoteSourceRef({ kind: "dm", seq: m.seq })
      const quote = buildTextSelectionQuote(m.id, quotedText, undefined, {
        sourceRef,
        sourceSeq: m.seq ?? null,
        sourceChannelId: dmId,
      })
      if (quote) insertComposerQuote(quote)
    },
    onQuoteBlock: (id: string, block: BlockQuotePayload) => {
      const m = messagesRef.current.find((x) => x.id === id)
      if (!m || m.failed) return
      const sourceRef = formatQuoteSourceRef({ kind: "dm", seq: m.seq })
      insertComposerQuote({
        messageId: m.id,
        kind: block.kind,
        preview: block.preview,
        quotedText: block.quotedText,
        ...(sourceRef ? { sourceRef } : {}),
        ...(typeof m.seq === "number" && m.seq >= 1 ? { sourceSeq: m.seq } : {}),
        sourceChannelId: dmId,
      })
    },
    onCopy: (id: string, selectedText?: string) => {
      const m = messagesRef.current.find((x) => x.id === id)
      const content = m ? (selectedText ?? m.content ?? "") : ""
      if (content) {
        const assertActive = sendView.capture()
        void copyTextWithFeedback(content, {
          assertActive,
          onSuccess: () => toast(i18n.tools_shell_copied_sr()),
          onError: () => toast.error(i18n.community_shell_inbox_copy_failed()),
        })
      }
    },
    // A DM is a channel (type='dm'), so its id IS the mark route's channelId.
    onMark: (id: string) => toggleMark(dmId, id),
    onDelete: async (id: string) => {
      const assertActive = sendView.capture()
      assertActive()
      try {
        await deleteMessageAsync({ channelId: dmId, messageId: id, assertActive })
        toast(i18n.community_schedule_source_deleted_badge())
      } catch (error) {
        if (!isAbortError(error)) {
          toastApiError(error, i18n.community_channels_dm_delete_message_failed(), assertActive)
        }
        throw error
      }
    },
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
  }), [toggleReaction, dmId, currentUser.id, addReaction, messagesRef, setReplyTo, insertComposerQuote, toggleMark, deleteMessageAsync, sendAllowedRef, retryDmMessage, sendView, communityRuntime.messageStream.actions, uiHandlers])

  const sendDmDecisionReply = useCallback(async (
    messageId: string,
    content: string,
    nonce: string,
  ): Promise<{ replyToId: string | null; queued?: boolean }> => {
    if (!sendAllowed) throw new Error(i18n.community_channels_dm_cannot_send())
    const assertActive = sendView.capture()
    const target = messages.find((m) => m.id === messageId)
    const receipt = acceptDmMessage({
      assertActive,
      dmId,
      content,
      nonce,
      analyticsOperation: "decision_card.respond",
      replyTo: {
        id: messageId,
        ...(target?.seq != null ? { seq: target.seq } : {}),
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
      throw new Error(i18n.community_channels_dm_send_answer_failed())
    }
    if (hasMoreNewerMessages) jumpToPresent()
    setLocalSubmitVersion((version) => version + 1)
    communityWsEndTyping(communityRuntime, { channelId: dmId })
    return { replyToId: messageId, queued: true }
  }, [acceptDmMessage, communityRuntime, currentUser.avatar, currentUser.id, currentUser.name, dmId, hasMoreNewerMessages, jumpToPresent, messages, sendAllowed, sendView, setLocalSubmitVersion])

  const commitDirectDmSend = useCallback((
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: MentionType,
    meta?: ComposerSendMeta,
  ): boolean => {
    if (!sendAllowed) return false
    const assertActive = sendView.capture()
    let effectiveReplyTo = replyTo ?? undefined
    if (!effectiveReplyTo && meta?.inferredReplyToId) {
      const target = messagesRef.current.find((x) => x.id === meta.inferredReplyToId)
      if (target && !target.failed) {
        effectiveReplyTo = {
          id: target.id,
          ...(target.seq != null ? { seq: target.seq } : {}),
          ...(target.authorId ? { authorId: target.authorId } : {}),
          authorName: target.authorName ?? "",
          text: messagePreviewText(target),
        }
      }
    }
    const receipt = acceptDmMessage({
      assertActive,
      dmId,
      content: markdown,
      replyTo: effectiveReplyTo,
      ...(isGroupDm && mentionType ? { mentionType } : {}),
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
  }, [
    acceptDmMessage,
    communityRuntime,
    currentUser.avatar,
    currentUser.id,
    currentUser.name,
    dmId,
    hasMoreNewerMessages,
    isGroupDm,
    jumpToPresent,
    messagesRef,
    replyTo,
    sendAllowed,
    sendView,
    setLocalSubmitVersion,
    setReplyTo,
  ])

  const dmMentionPeer = useMemo(
    () => (dm && peerId ? { userId: peerId, name: dm.name, avatar: dm.avatar } : null),
    [dm, peerId],
  )
  const dmMentionGroup = useDmMentionGroup({
    dmId,
    isGroupDm,
    dms,
    friendsQuery,
    currentUser: { id: currentUser.id, name: currentUser.name, avatar: currentUser.avatar },
    peer: dmMentionPeer,
    peerOwnedByViewer: Boolean(ownedBotId),
    composerRef,
    captureActiveView: sendView.capture,
    acceptDmMessage,
    commitDirectDmSend,
    onEndTyping: useCallback(() => communityWsEndTyping(communityRuntime, { channelId: dmId }), [communityRuntime, dmId]),
    clearReplyTo: useCallback(() => setReplyTo(null), [setReplyTo]),
    navigateToDm: useCallback((href: string) => {
      uiHandlers.cancelPendingNavigation?.()
      uiHandlers.navigatePath?.(href)
    }, [uiHandlers]),
  })

  // 1:1 DM intercepts eligible non-current @mentions before sending; group_dm forwards mentionType (e.g. @everyone).
  const acceptDmSend = (
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: MentionType,
    meta?: ComposerSendMeta,
  ): boolean => {
    if (!sendAllowed) return false
    if (dmMentionGroup.interceptSend(markdown, attachments, mentionType, meta)) return false
    return commitDirectDmSend(markdown, attachments, mentionType, meta)
  }

  const handleJumpToQuote = useCallback((target: QuoteChipJumpTarget) => {
    if (target.sourceSeq !== null) {
      jumpToSeq(target.sourceSeq)
      return
    }
    if (target.messageId) {
      openContextId(target.messageId)
    }
  }, [jumpToSeq, openContextId])

  const handleTyping = useCallback(() => {
    if (sendAllowedRef.current) communityWsSendTyping(communityRuntime, { channelId: dmId })
  }, [communityRuntime, dmId, sendAllowedRef])

  const loadingOwnership = resolveDmLoadingOwnership({
    hasDm: isGroupDm ? Boolean(directoryDm || routeChannel) : !!dm,
    dmsLoading,
    messagesLoading,
  })
  const handleOpenGroupDmThread = useCallback((threadId: string) => {
    if (!isGroupDm) return
    if (onOpenThread) {
      onOpenThread(threadId)
      return
    }
    uiHandlers.cancelPendingNavigation?.()
    uiHandlers.navigatePath?.(dmHref(threadId))
  }, [isGroupDm, onOpenThread, uiHandlers])

  const handleCreateGroupDmThread = useCallback((id: string) => {
    if (!isGroupDm) return
    void (async () => {
      const original = sendView.capture()
      original()
      const message = messagesRef.current.find((item) => item.id === id)
      const name = deriveThreadName(message, displayName)
      const timerToken = startAnalyticsTimer("nav", "thread.open", { surface: "create" })
      try {
        const created = await createThreadAsync({
          serverId: null,
          channelId: dmId,
          messageId: id,
          name,
          assertActive: original,
        })
        original()
        handleOpenGroupDmThread(created.id)
      } catch (error) {
        failAnalyticsTimer("nav", error, timerToken)
        toastApiError(error, i18n.community_channels_dm_create_thread_failed(), original)
      }
    })()
  }, [createThreadAsync, displayName, dmId, handleOpenGroupDmThread, isGroupDm, messagesRef, sendView])

  const routeReady = historyAllowed && !navigationBlocked
  useEffect(() => {
    if (embedded || !conversationActive || !routeCommitted) return
    desktopTabs?.clearSilentRestoreAnchorSeq(dmHref(dmId))
    if (!routeReady) return
    commitCommunityChannelRoute(currentUser.id, null, dmId)
  }, [conversationActive, currentUser.id, desktopTabs, dmId, embedded, routeCommitted, routeReady])
  useNativeSystemNotificationConversationDismissal(
    currentUser.id,
    { kind: "dm", channelId: dmId },
    conversationActive && routeCommitted && routeReady,
    ...(embedded ? [{ embedded: true }] : []),
  )

  const hasDisplayableCache = historyAllowed && (messages.length > 0 || initialDisplayReady)
  const dmIdentityPending = !dm && !hasDisplayableCache && !metadata.revoked && !metadata.denied && !dmBlocked && navigationBlocked && !initialLoadError && metadata.status !== "retryable-error" && !isGroupDm
  const dmFullFramePending = !readDenied && !isGroupDm && !historyAllowed && loadingOwnership.fullFramePending
  const dmPending = dmIdentityPending || dmFullFramePending

  const missingPeerError = !readDenied && !isGroupDm && !dmPending && !historyAllowed && (loadingOwnership.missingPeer || !dm)
  const hasBodyOverride = dmBlocked
    || readDenied
    || metadata.status === "retryable-error"
    || (!historyAllowed && Boolean(initialLoadError))
  const dmLoadingPending = !missingPeerError && !hasBodyOverride && (dmPending || !historyAllowed || loadingOwnership.messageBodyLoading)
  useReportSkeletonVisibility(dmLoadingPending)

  if (missingPeerError) {
    return <DmRouteErrorFrame source="dm_missing_peer" error={dmsQuery.error} onRetry={() => { void dmsQuery.refetch({ cancelRefetch: false }) }}
      retrying={dmsQuery.isFetching} reserveBackSlot />
  }

  const bodyOverride = dmBlocked
    ? null
    : readDenied
      ? (
        <div role="alert" className="flex min-h-0 flex-1 flex-col p-4">
          <EmptyState icon={Lock} label={i18n.community_messages_access_denied()} />
        </div>
      )
      : metadata.status === "retryable-error"
        ? <ConversationResolutionErrorFrame as="div" source="dm_metadata" error={metadata.error} onRetry={metadata.retry} retrying={metadata.retrying} />
        : !historyAllowed && initialLoadError
          ? <ConversationResolutionErrorFrame as="div" source="dm_messages" error={initialLoadError} onRetry={retryInitialLoad} retrying={retryingInitialLoad} />
          : undefined

  return (
    <MessagePaneNavigationProvider channelId={dmId} jumpToSeq={jumpToSeq}>
    <ConversationSurface
      channelId={dmId}
      subtype="dm"
      embedded={embedded}
      loadingPending={dmLoadingPending}
      loadingPendingLabel={i18n.community_channels_dm_loading_aria()}
      navSeqKey={anchorSeq}
      header={isGroupDm ? (
        <GroupDmHeader
          group={group}
          notifLevel={(notifications.channel[dmId] ?? notifLevelDisplay("all")) as NotifLevel}
          onSetNotifLevel={(level) => setNotification.mutate({ channelId: dmId, level }, {
            onError: (error) => toastApiError(error, i18n.community_shell_sidebar_notif_update_failed()),
          })}
          onBack={goBack}
        />
      ) : dm ? <DmHeader
        dm={dm}
        titleState={titleState}
        onBack={goBack}
        onRetryIdentity={!peerProfile?.name ? () => { void dmsQuery.refetch({ cancelRefetch: false }) } : undefined}
        retryingIdentity={dmsQuery.isFetching}
        notifLevel={(notifications.channel[dmId] ?? notifLevelDisplay("all")) as NotifLevel}
        onSetNotifLevel={(level) => setNotification.mutate({ channelId: dmId, level }, {
          onError: (error) => toastApiError(error, i18n.community_shell_sidebar_notif_update_failed()),
        })}
      /> : <DmHeaderSkeleton titleState={titleState === "unavailable" ? "unavailable" : "pending"} onBack={goBack} onRetryIdentity={() => { void dmsQuery.refetch({ cancelRefetch: false }) }} retryingIdentity={dmsQuery.isFetching} />}
      bodyOverride={bodyOverride}
      messageListProps={bodyOverride === undefined ? {
        ...buildMessageListProps(dmFeed),
        onOpenContextId: openContextId,
        onOpenContextSeq: jumpToSeq,
        variant: "dm",
        channel: displayName,
        messages,
        privateEvents: privateEvents.length > 0 ? privateEvents : undefined,
        loading: dmLoadingPending,
        initialScrollReady: !dmPending && dmFeed.initialDisplayReady,
        retryingInitialLoad: retryingInitialLoad || messagesFetching,
        newDividerBefore,
        onOpenThread: isGroupDm ? handleOpenGroupDmThread : ignoreDmThread,
        onCreateThread: isGroupDm && sendAllowed ? handleCreateGroupDmThread : undefined,
        onToggleReaction: dmBlocked ? undefined : messageActions.onToggleReaction,
        onReact: dmBlocked ? undefined : messageActions.onReact,
        onReply: dmBlocked ? undefined : messageActions.onReply,
        onQuote: !inputActive || dmBlocked || !sendAllowed ? undefined : messageActions.onQuote,
        onQuoteBlock: !inputActive || dmBlocked || !sendAllowed ? undefined : messageActions.onQuoteBlock,
        onSubmitDecisionCard: sendAllowed ? sendDmDecisionReply : undefined,
        onCopy: messageActions.onCopy,
        onDelete: dmBlocked ? undefined : messageActions.onDelete,
        onMark: dmBlocked ? undefined : messageActions.onMark,
        onRetry: sendAllowed ? messageActions.onRetry : undefined,
        onDismiss: dmBlocked ? undefined : messageActions.onDismiss,
        onPreviewImage: messageActions.onPreviewImage,
        onPreviewAttachment: messageActions.onPreviewAttachment,
        onOpenProfile: openProfile,
        resolveUserName,
        resolveAuthorMentionText: isGroupDm ? resolveAuthorMentionText : undefined,
        onInsertMentionText: isGroupDm ? insertMentionText : undefined,
        onScrollRoot: setScrollRootEl,
        scrollToMessageId: scrollTargetId,
        onScrollTargetConsumed: consumeScrollTarget,
        onUserTakeover: dmFeed.onUserTakeover,
        viewerUserId: currentUser.id,
        active: routeCommitted,
        positioningActive: true,
        localSubmitVersion,
        unreadCount,
        typingScope,
        embedded,
        emptyStateTelemetry: {
          surface: "dm_hero",
          variant: isGroupDm ? "group_dm_empty" : "dm_empty",
        },
        hero: isGroupDm ? (
          <GroupDmHero group={group} />
        ) : dm ? <DmHero dm={dm} onOpenProfile={openHeroProfile} /> : <>
          <Skeleton className="mb-3 size-16 rounded-full" />
          <Skeleton className="h-8 w-48 rounded" />
          <Skeleton className="mt-1 h-5 w-72 max-w-full rounded" />
        </>,
      } : undefined}
      footerProps={{
        "data-onboarding-target": "dm-composer",
        "data-onboarding-name": displayName,
        inert: !inputActive,
      }}
      inputActive={inputActive}
      footer={dmBlocked ? (
        <div
          data-testid={tid.dmBlockedNotice}
          className="flex min-h-15 flex-wrap items-center justify-center gap-3 bg-muted/35 px-4 text-sm text-muted-foreground"
        >
          <span>
            {titleState === "ready"
              ? i18n.community_channels_dm_blocked_named({ name: displayName })
              : i18n.community_channels_dm_blocked_unnamed()}
          </span>
          {peerId ? (
            <Button
              type="button"
              variant="outline"
              disabled={unblockUser.isPending}
              onClick={() => unblockUser.mutate(
                { userId: peerId },
                { onError: (error) => toastApiError(error, i18n.community_channels_dm_unblock_failed()) },
              )}
            >
              {unblockUser.isPending
                ? i18n.community_channels_dm_unblocking()
                : i18n.community_social_friends_unblock()}
            </Button>
          ) : null}
        </div>
      ) : readDenied ? null : !sendAllowed ? <ComposerSkeleton /> : (
        <Composer
          ref={composerRef}
          sendContract="accepted"
          enableMemes
          channel={displayName}
          channelType={metadata.data?.type}
          context={isGroupDm ? "channel" : "dm-contacts"}
          members={isGroupDm ? orderedGroupComposerMembers : dmMentionGroup.candidates}
          mentionCandidates={isGroupDm ? {
            loading: group.membersLoading,
            failed: group.membersFailed,
            retry: group.refetchMembers,
          } : undefined}
          channelRefCandidates={channelRefCandidates}
          channelRefCandidateSource={channelRefCandidateSource}
          onChannelRefIntent={handleChannelRefIntent}
          onJumpToQuote={handleJumpToQuote}
          onAcceptSend={acceptDmSend}
          onTyping={handleTyping}
          replyingTo={replyTo ?? undefined}
          onCancelReply={() => setReplyTo(null)}
          autoFocus={bp === "desktop" && !embedded}
          deferEditorMount={bp === "mobile" || embedded}
          draftKey={`dm/${dmId}`}
        />
      )}
      sidePanel={isGroupDm ? (
        <GroupDmSidePanel
          dmId={dmId}
          viewerUserId={currentUser.id}
          historyAllowed={historyAllowed}
          group={group}
          onOpenThread={handleOpenGroupDmThread}
          onOpenProfile={openProfile}
        />
      ) : undefined}
      dialogs={(
        <>
          {dmMentionGroup.dialog.open && (
            <DmMentionGroupDialog
              open
              members={dmMentionGroup.dialog.members}
              pending={dmMentionGroup.dialog.pending}
              error={dmMentionGroup.dialog.error}
              onOpenChange={(next) => {
                if (!next) dmMentionGroup.dialog.onClose()
              }}
              onAccept={dmMentionGroup.dialog.onAccept}
              onDismiss={dmMentionGroup.dialog.onDismiss}
              onMute={dmMentionGroup.dialog.onMute}
            />
          )}
          {isGroupDm && group.inviteOpen && (
            <GroupDmInviteDialog
              channelId={dmId}
              groupName={group.displayName}
              open={group.inviteOpen}
              onOpenChange={group.setInviteOpen}
              existingMemberIds={group.existingMemberIds}
              currentMemberCount={group.memberCount}
            />
          )}
          {historyAllowed && <MessageContextSheet
            open={contextSheetSeq !== null || contextSheetId !== null}
            onOpenChange={(v) => { if (!v) { setContextSheetSeq(null); setContextSheetId(null) } }}
            channelId={dmId}
            targetSeq={contextSheetSeq}
            targetMessageId={contextSheetId ?? undefined}
            type="dm"
            isGroupDm={isGroupDm}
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
    </MessagePaneNavigationProvider>
  )
}
