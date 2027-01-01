"use client"
import { useFocusedMessageNavigation } from "@/contexts/community/desktop-tabs"
import { createAtom, createStore, useAtom, useCreateAtom } from "@tanstack/react-store";
import { formatHandle, messagePreviewText } from "@alook/shared"
import { formatQuoteSourceRef, type QuoteChipJumpTarget } from "@/lib/community/messages/message-selection-quote"
import { useCanonicalMessagesById } from "@/lib/community-db/projections"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useQueryClient } from "@tanstack/react-query"

import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { assertCommunityLiveSnapshotTokenCurrent, captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { useCommunityRuntime } from "@/stores/community/runtime"


import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { materializeIntent } from "@/lib/community/messages/message-stream"
import { presentCanonicalMessage } from "@/lib/community/messages/message-wire"
import { messageScopeKey } from "@/stores/community/message-stream-store"
import { useConversationActivity } from "@/contexts/view-activity"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCommunityApplicationSelector } from "@/hooks/community/use-community-application-location"
import type { CommunityApplicationLocationSnapshot } from "@/lib/community/navigation/application-location"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import type { MentionType } from "@alook/shared"

import type { Msg } from "@/lib/community/models/message"
import type { ComposerSendMeta, SendAttachment } from "../composer/composer"
import {
  useCommunityStore,
} from "@/stores/community"
import {
  useAddReactionApi,
  useCreateThread,
  useDeleteMessage,
  usePinMessage,
  useSendMessage,
  useToggleMark,
  useToggleReactionApi,
  useUnpinMessage,
  useUploadFile,
} from "@/hooks/community/mutations"
import { communityWsSendTyping } from "@/hooks/community/use-community-ws"
import {
  createMessageActions,
  type MessageActionContext,
} from "./message-channel-controller-actions"
import {
  acceptChannelMessage,
  runAcceptedMessageIntent,
} from "./message-channel-controller-send"
import { channelHref, dmHref, removeCommunityParam } from "@/lib/community/navigation/community-route"
import { THREAD_OPENER_HANDOFF_PARAM } from "@/hooks/community/thread-opener-read-handoff"
import type {
  MessageChannelControllerProps,
  MessageChannelControllerValue,
  MessageContextTarget,
  ReplyTarget,
} from "./message-channel-controller-types"

const EMPTY_PINNED_IDS = new Set<string>()

export function useMessageChannelController({
  channelId,
  serverId,
  serverParam,
  channelName,
  forumParentChannelId,
  viewer,
  anchorMessageId = null,
  anchorSeq = null,
  silentAnchorRestore = false,
  feed,
  uiHandlers,
  onOpenThread,
  onOpenPinned,
  onInsertQuote,
}: Omit<MessageChannelControllerProps, "children">): MessageChannelControllerValue {
  const active = useConversationActivity()
  const committedFeed = useRef(feed)
  useLayoutEffect(() => { committedFeed.current = feed }, [feed])
  const profileQueryClient = useQueryClient()
  const communityRuntime = useCommunityRuntime()
  const source = useCommunityViewSource(`message-actions:${serverId ?? "dm"}:${channelId}`)
  const router = useRouter()
  const expectedPath = serverParam ? channelHref(serverParam, channelId) : dmHref(channelId)
  const selectSeqHref = useCallback((snapshot: CommunityApplicationLocationSnapshot) => {
    if (snapshot.pathname !== expectedPath) return ""
    const queryIndex = snapshot.href.indexOf("?")
    if (queryIndex === -1) return ""
    const searchParams = new URLSearchParams(snapshot.href.slice(queryIndex + 1))
    if (!searchParams.get("seq") || searchParams.get(THREAD_OPENER_HANDOFF_PARAM) !== null) return ""
    return snapshot.href
  }, [expectedPath])
  const selectFallbackSeqHref = useCallback((pathname: string, searchParams: Pick<URLSearchParams, "get" | "toString"> | null) => {
    if (pathname !== expectedPath || !searchParams) return ""
    if (!searchParams.get("seq") || searchParams.get(THREAD_OPENER_HANDOFF_PARAM) !== null) return ""
    const search = searchParams.toString()
    return search ? `${pathname}?${search}` : ""
  }, [expectedPath])
  const seqRouteHref = useCommunityApplicationSelector(selectSeqHref, selectFallbackSeqHref)
  const [replyIntent, setReplyTo] = useAtom(useCreateAtom<ReplyTarget | null>(null))
  const replyIds = useMemo(() => replyIntent ? [replyIntent.id] : [], [replyIntent])
  const replyResources = useCanonicalMessagesById(replyIds)
  const replyMessage = replyIntent ? replyResources?.get(replyIntent.id) : undefined
  const replyTo = useMemo(() => {
    if (!replyIntent || replyMessage?.deletedAt) return null
    return replyMessage
      ? {
          ...replyIntent,
          ...(replyMessage.seq != null ? { seq: replyMessage.seq } : {}),
          text: messagePreviewText(replyMessage),
        }
      : replyIntent
  }, [replyIntent, replyMessage])
  const [localSubmitVersion, setLocalSubmitVersion] = useAtom(useCreateAtom(0))
  const resolvedAnchorMessageId = feed.resolvedAnchorMessageId ?? anchorMessageId ?? null
  const initialScrollTargetId = silentAnchorRestore ? null : resolvedAnchorMessageId
  const [targetEntryState, setTargetEntryState] = useState(() => ({
    entry: feed.positionEntry,
    atom: createAtom<string | null>(initialScrollTargetId),
    initialAnchorApplied: silentAnchorRestore || initialScrollTargetId !== null,
    consumed: false,
    userTakenOver: false,
  }))
  let targetEntry = targetEntryState
  if (targetEntry.entry !== feed.positionEntry) {
    targetEntry = {
      entry: feed.positionEntry,
      atom: createAtom<string | null>(initialScrollTargetId),
      initialAnchorApplied: silentAnchorRestore || initialScrollTargetId !== null,
      consumed: false,
      userTakenOver: false,
    }
    setTargetEntryState(targetEntry)
  } else if (
    !silentAnchorRestore
    && resolvedAnchorMessageId !== null
    && !targetEntry.initialAnchorApplied
    && !targetEntry.consumed
    && !targetEntry.userTakenOver
  ) {
    targetEntry = {
      ...targetEntry,
      atom: createAtom<string | null>(resolvedAnchorMessageId),
      initialAnchorApplied: true,
    }
    setTargetEntryState(targetEntry)
  }
  const [scrollTargetId, setScrollTargetId] = useAtom(targetEntry.atom)
  const [contextTarget, setContextTarget] = useAtom(useCreateAtom<MessageContextTarget | null>(null))
  const { mutateAsync: sendMessageAsync } = useSendMessage()
  const toggleReactionApi = useToggleReactionApi()
  const addReactionApi = useAddReactionApi()
  const { mutate: pinMessageMutate } = usePinMessage()
  const { mutate: unpinMessageMutate } = useUnpinMessage()
  const toggleMark = useToggleMark()
  const { mutateAsync: createThreadAsync } = useCreateThread()
  const { mutateAsync: deleteMessageAsync } = useDeleteMessage()
  const { mutateAsync: uploadFileAsync } = useUploadFile()
  const typingScope = `ch:${channelId}`
  const pinnedIds = useMemo(() => {
    const sourceIds = feed.pinnedIds
    if (sourceIds) return sourceIds.length === 0 ? EMPTY_PINNED_IDS : new Set(sourceIds)
    return feed.pinned.length === 0 ? EMPTY_PINNED_IDS : new Set(feed.pinned.map((message) => message.id))
  }, [feed.pinnedIds, feed.pinned])
  const consumeScrollTarget = useCallback((targetId: string) => {
    let matched = false
    setScrollTargetId((current) => {
      if (current !== targetId) return current
      matched = true
      return null
    })
    if (matched) {
      setTargetEntryState((current) => (
        current.entry === targetEntry.entry && (!current.consumed || !current.initialAnchorApplied)
          ? { ...current, consumed: true, initialAnchorApplied: true }
          : current
      ))
    }
  }, [setScrollTargetId, targetEntry.entry])
  const onUserTakeover = useCallback(() => {
    setTargetEntryState((current) => (
      current.entry === targetEntry.entry && (!current.userTakenOver || !current.initialAnchorApplied)
        ? { ...current, userTakenOver: true, initialAnchorApplied: true }
        : current
    ))
    committedFeed.current.onUserTakeover?.()
  }, [targetEntry.entry])

  useEffect(() => {
    if (!scrollTargetId) return
    if (feed.messages.some((message) => message.id === scrollTargetId)) return
    if (feed.isError) {
      setScrollTargetId((current) => (current === scrollTargetId ? null : current))
    }
  }, [scrollTargetId, feed.messages, feed.isError, setScrollTargetId])

  useEffect(() => {
    setReplyTo(null)
    setContextTarget(null)
  }, [channelId, setContextTarget, setReplyTo])

  const openContextSeq = useCallback((seq: number) => {
    setContextTarget((current) => (
      current ? { ...current, seq, messageId: undefined } : { serverId, channelId, label: channelName, seq }
    ))
  }, [setContextTarget, serverId, channelId, channelName])

  const openContextId = useCallback((messageId: string) => {
    source.capture()()
    const row = getCommunityDbRegistry(profileQueryClient)?.collections.messages.get(messageId)
    if (row?.channelId === channelId && row.seq != null) {
      setContextTarget({ serverId, channelId, label: channelName, seq: row.seq })
      return
    }
    setContextTarget({ serverId, channelId, label: channelName, messageId })
  }, [source, profileQueryClient, setContextTarget, serverId, channelId, channelName])

  const onSheetReply = useCallback((target: ReplyTarget, origin: { channelId: string; serverId?: string | null } | null = contextTarget) => {
    if (origin && origin.channelId !== channelId) {
      communityRuntime.ui.actions.setPendingReply({ channelId: origin.channelId, target })
      setContextTarget(null)
      if (origin.serverId) uiHandlers.navigate?.(origin.serverId, origin.channelId)
      else uiHandlers.navigatePath?.(dmHref(origin.channelId))
      return
    }
    setReplyTo(target)
    setContextTarget(null)
  }, [contextTarget, channelId, setReplyTo, setContextTarget, communityRuntime.ui.actions, uiHandlers])

  const pendingReply = useCommunityStore((state) => state.pendingReply)
  useEffect(() => {
    if (!active || !pendingReply || pendingReply.channelId !== channelId) return
    setReplyTo(pendingReply.target)
    communityRuntime.ui.actions.setPendingReply(null)
  }, [active, pendingReply, channelId, setReplyTo, communityRuntime.ui.actions])

  const actionContext = useMemo(() => ({ scope: [communityRuntime, channelId], store: createStore<MessageActionContext>({
    messageIds: [],
    pinnedIds: new Set<string>(),
    channelName: "",
    uiHandlers: {},
  }) }), [communityRuntime, channelId]).store
  useLayoutEffect(() => {
    actionContext.setState(() => ({
      messageIds: feed.messages.map((message) => message.id),
      pinnedIds,
      channelName,
      uiHandlers,
      onOpenThread,
      onOpenPinned,
    }))
  }, [actionContext, feed.messages, pinnedIds, channelName, uiHandlers, onOpenThread, onOpenPinned])
  const getMessage = useCallback((id: string): Msg | undefined => {
    const registry = getCommunityDbRegistry(profileQueryClient)
    const row = registry?.collections.messages.get(id)
    let message: Msg | undefined = row?.channelId === channelId ? presentCanonicalMessage(row, row.replyToId ? registry?.collections.messages.get(row.replyToId) : undefined) : undefined
    if (!message) {
      const intents = communityRuntime.messageStream.get().entries.get(
        messageScopeKey({ kind: serverId ? "channel" : "dm", id: channelId }),
      )?.state.outboxByNonce.values()
      const intent = [...(intents ?? [])].find((item) => item.tempId === id)
      if (intent) message = materializeIntent(intent)
    }
    if (!message) return undefined
    const profile = message.authorId ? registry?.collections.profiles.get(message.authorId) : undefined
    const identity = profile ? readCommunityProfile(profile, profile.id) : null
    return identity ? { ...message, authorName: identity.name, authorAvatar: identity.avatar, authorAvatarVersion: identity.avatarVersion } : message
  }, [profileQueryClient, communityRuntime, channelId, serverId])

  const jumpToSeq = useCallback((seq: number) => {
    source.capture()()
    const message = actionContext.get().messageIds.map(getMessage).find((item) => item?.seq === seq)
    startAnalyticsTimer("anchor.jump", "anchor.jump", {
      surface: serverId ? "channel" : "dm",
      target: message ? "in_window" : "context_sheet",
    })
    if (message) setScrollTargetId(message.id)
    else setContextTarget({ serverId, channelId, label: channelName, seq })
  }, [source, actionContext, getMessage, setScrollTargetId, setContextTarget, serverId, channelId, channelName])

  const openFocused = useFocusedMessageNavigation()
  const jumpToQuote = useCallback((target: QuoteChipJumpTarget) => {
    if (target.sourceChannelId && target.sourceChannelId !== channelId) {
      if (target.sourceSeq !== null) {
        if (openFocused) openFocused(serverId, target.sourceChannelId, target.sourceSeq)
        else if (serverId) uiHandlers.navigate?.(serverId, target.sourceChannelId, { seq: target.sourceSeq })
        else uiHandlers.navigatePath?.(`${dmHref(target.sourceChannelId)}?seq=${target.sourceSeq}`)
      }
      return
    }
    if (target.sourceSeq !== null) {
      jumpToSeq(target.sourceSeq)
      return
    }
    if (target.messageId) {
      source.capture()()
      const message = getMessage(target.messageId)
      startAnalyticsTimer("anchor.jump", "anchor.jump", {
        surface: serverId ? "channel" : "dm",
        target: message ? "in_window" : "context_sheet",
      })
      if (message) setScrollTargetId(message.id)
      else setContextTarget({ serverId, channelId, label: channelName, messageId: target.messageId })
    }
  }, [channelId, channelName, getMessage, jumpToSeq, openFocused, serverId, setContextTarget, setScrollTargetId, source, uiHandlers])

  const resolveQuoteSourceRef = useCallback((seq?: number): string | null => {
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return null
    if (!serverId) {
      return formatQuoteSourceRef({ kind: "dm", seq })
    }
    const registry = getCommunityDbRegistry(profileQueryClient)
    const server = registry?.collections.servers.get(serverId)
    const serverHandle = server?.name && server?.discriminator
      ? formatHandle(server.name, server.discriminator)
      : null
    if (!serverHandle) return null
    const channel = registry?.collections.channels.get(channelId)
    const parentId = channel?.parentChannelId ?? forumParentChannelId ?? null
    if (channel?.type === "thread" || parentId) {
      const parentChannel = parentId ? registry?.collections.channels.get(parentId) : undefined
      const rootSeq = (typeof channel?.openerSeq === "number" && channel.openerSeq >= 1 ? channel.openerSeq : undefined)
        ?? (channel?.parentMessageId ? registry?.collections.messages.get(channel.parentMessageId)?.seq : undefined)
      return formatQuoteSourceRef({
        kind: "thread",
        serverHandle,
        parentChannelName: parentChannel?.name ?? null,
        rootSeq: rootSeq ?? null,
        seq,
      })
    }
    return formatQuoteSourceRef({
      kind: "channel",
      serverHandle,
      channelName: channel?.name ?? channelName,
      seq,
    })
  }, [channelId, channelName, forumParentChannelId, profileQueryClient, serverId])

  const seqParam = useMemo(() => {
    if (!seqRouteHref) return null
    const queryIndex = seqRouteHref.indexOf("?")
    if (queryIndex === -1) return null
    return new URLSearchParams(seqRouteHref.slice(queryIndex + 1)).get("seq")
  }, [seqRouteHref])
  useEffect(() => {
    if (!active || !seqRouteHref || !seqParam) return
    const seq = Number(seqParam)
    if (!Number.isSafeInteger(seq) || seq < 1) return
    const takenOverEntryAnchor = anchorSeq === seq && targetEntry.userTakenOver
    const message = feed.messages.find((item) => item.seq === seq)
      ?? actionContext.get().messageIds.map(getMessage).find((item) => item?.seq === seq)
    if (!takenOverEntryAnchor) {
      if (message) {
        setScrollTargetId(message.id)
      } else if (
        anchorSeq === seq
        && feed.resolvedAnchorMessageId
        && feed.targetPositionDataState !== "pending"
        && !feed.retryingInitialLoad
        && !feed.isError
        && !feed.targetLoadError
      ) {
        setScrollTargetId(feed.resolvedAnchorMessageId)
      } else if (
        anchorSeq === seq
        && (
          feed.targetPositionDataState === "pending"
          || feed.retryingInitialLoad
          || feed.isLoading
          || feed.isFetching
          || (!feed.initialDisplayReady && !feed.isError && !feed.targetLoadError)
        )
      ) {
        return
      } else if (anchorSeq === seq && (feed.isError || feed.targetLoadError || feed.targetPositionDataState === "error")) {
        return
      } else if (anchorSeq === seq) {
        return
      } else {
        setContextTarget({ serverId, channelId, label: channelName, seq })
      }
    }
    router.replace(removeCommunityParam(seqRouteHref, "seq"), { scroll: false })
  }, [
    active,
    anchorSeq,
    seqParam,
    seqRouteHref,
    serverId,
    channelId,
    channelName,
    router,
    actionContext,
    getMessage,
    feed.messages,
    feed.resolvedAnchorMessageId,
    feed.targetPositionDataState,
    feed.retryingInitialLoad,
    feed.isLoading,
    feed.isFetching,
    feed.initialDisplayReady,
    feed.isError,
    feed.targetLoadError,
    setContextTarget,
    setScrollTargetId,
    targetEntry.userTakenOver,
  ])

  const messageScope = useMemo(
    () => (
      serverId
        ? { kind: "channel" as const, id: channelId, serverId }
        : { kind: "dm" as const, id: channelId }
    ),
    [channelId, serverId],
  )

  const captureSendCommand = useCallback(() => {
    const assertActive = source.capture()
    assertActive()
    const token = captureCommunityLiveSnapshotToken(profileQueryClient, channelId)
    const assertCommand = () => assertCommunityLiveSnapshotTokenCurrent(profileQueryClient, token, undefined)
    assertCommand()
    return { assertActive, assertCommand }
  }, [source, profileQueryClient, channelId])

  const runAcceptedIntent = useCallback(async (nonce: string, command = captureSendCommand()) => {
    const { assertActive, assertCommand } = command
    await runAcceptedMessageIntent({
    runtime: communityRuntime,
      assertActive,
      assertCommand,
      messageScope,
      nonce,
      uploadFileAsync,
      sendMessageAsync,
      channelId,
      forumParentChannelId,
      serverId,
      viewer: { id: viewer.id, name: viewer.name, avatar: viewer.avatar },
    })
  }, [captureSendCommand, communityRuntime, messageScope, uploadFileAsync, sendMessageAsync, channelId, forumParentChannelId, serverId, viewer.id, viewer.name, viewer.avatar])

  const messageActions = useMemo(() => createMessageActions({
    runtime: communityRuntime,
    actionContext,
    getMessage,
    captureView: source.capture,
    serverId,
    channelId,
    viewerUserId: viewer.id,
    setReplyTo,
    onInsertQuote,
    resolveQuoteSourceRef,
    toggleReactionApi,
    addReactionApi,
    unpinMessageMutate,
    pinMessageMutate,
    toggleMark,
    createThreadAsync,
    deleteMessageAsync,
    messageScope,
    runAcceptedIntent,
  }), [communityRuntime, actionContext, getMessage, source.capture, serverId, channelId, viewer.id, setReplyTo, onInsertQuote, resolveQuoteSourceRef, toggleReactionApi, addReactionApi, unpinMessageMutate, pinMessageMutate, toggleMark, createThreadAsync, deleteMessageAsync, messageScope, runAcceptedIntent])

  const { hasMoreNewer } = feed
  const acceptMessage = useCallback((
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: MentionType,
    meta?: ComposerSendMeta,
  ): boolean => {
    if (committedFeed.current.navigationBlocked) return false
    const command = captureSendCommand()
    let effectiveReplyTo = replyTo
    if (!effectiveReplyTo && meta?.inferredReplyToId) {
      const target = getMessage(meta.inferredReplyToId)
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
    const accepted = acceptChannelMessage({
      runtime: communityRuntime,
      queryClient: profileQueryClient,
      markdown,
      attachments,
      mentionType,
      messageScope,
      viewer: { id: viewer.id, name: viewer.name, avatar: viewer.avatar },
      replyTo: effectiveReplyTo,
      runAcceptedIntent: (nonce) => runAcceptedIntent(nonce, command),
      channelId,
      clearReply: () => setReplyTo(null),
    })
    if (accepted) {
      if (hasMoreNewer) committedFeed.current.jumpToPresent()
      setLocalSubmitVersion((version) => version + 1)
    }
    return accepted
  }, [
    captureSendCommand, channelId, communityRuntime, getMessage, hasMoreNewer, messageScope,
    profileQueryClient, replyTo, runAcceptedIntent, setLocalSubmitVersion, setReplyTo,
    viewer.avatar, viewer.id, viewer.name,
  ])

  const sendDecisionReply = useCallback(async (
    messageId: string,
    content: string,
    nonce: string,
  ): Promise<{ replyToId: string | null; queued?: boolean }> => {
    if (committedFeed.current.navigationBlocked) {
      throw new Error("Conversation is unavailable")
    }
    const command = captureSendCommand()
    const target = getMessage(messageId)
    const decisionReplyTo: ReplyTarget = {
      id: messageId,
      ...(target?.seq != null ? { seq: target.seq } : {}),
      ...(target?.authorId ? { authorId: target.authorId } : {}),
      authorName: target?.authorName ?? "",
      text: target ? messagePreviewText(target) : "",
    }
    const accepted = acceptChannelMessage({
      runtime: communityRuntime,
      queryClient: profileQueryClient,
      markdown: content,
      messageScope,
      viewer: { id: viewer.id, name: viewer.name, avatar: viewer.avatar },
      replyTo: decisionReplyTo,
      nonce,
      analyticsOperation: "decision_card.respond",
      runAcceptedIntent: (acceptedNonce) => runAcceptedIntent(acceptedNonce, command),
      channelId,
    })
    if (!accepted) {
      throw new Error("Could not send answer — try again.")
    }
    if (hasMoreNewer) committedFeed.current.jumpToPresent()
    setLocalSubmitVersion((version) => version + 1)
    return { replyToId: messageId, queued: true }
  }, [
    captureSendCommand, channelId, communityRuntime, getMessage, hasMoreNewer, messageScope,
    profileQueryClient, runAcceptedIntent, setLocalSubmitVersion, viewer.avatar, viewer.id, viewer.name,
  ])

  const threadActions = useMemo(
    () => ({ ...messageActions, onCreateThread: undefined }),
    [messageActions],
  )

  const clearReply = useCallback(() => {
    setReplyTo(null)
  }, [setReplyTo])

  const handleTyping = useCallback(() => {
    if (committedFeed.current.navigationBlocked) return
    communityWsSendTyping(communityRuntime, { channelId })
  }, [channelId, communityRuntime])

  return useMemo<MessageChannelControllerValue>(() => ({
    feed,
    pinnedIds,
    replyTo,
    setReplyTo,
    clearReply,
    scrollTargetId,
    setScrollTargetId,
    consumeScrollTarget,
    onUserTakeover,
    contextTarget,
    setContextTarget,
    openContextSeq,
    openContextId,
    onSheetReply,
    jumpToSeq,
    jumpToQuote,
    messageActions,
    threadActions,
    acceptMessage,
    sendDecisionReply,
    localSubmitVersion,
    handleTyping,
    typingScope,
  }), [feed, pinnedIds, replyTo, setReplyTo, clearReply, scrollTargetId, setScrollTargetId, consumeScrollTarget, onUserTakeover, contextTarget, setContextTarget, openContextSeq, openContextId, onSheetReply, jumpToSeq, jumpToQuote, messageActions, threadActions, acceptMessage, sendDecisionReply, localSubmitVersion, handleTyping, typingScope])
}
