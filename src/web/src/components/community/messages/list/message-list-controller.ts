"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { isApprovalCardMessage, isWorkAgentApprovalCardMessage, type RenderMsg } from "@/lib/community/models/message"
import { flattenMessageItems, stabilizeFirstRowGrouping, type FirstMessageGrouping, type LeadingItemState } from "@/lib/community/messages/message-list-items"
import { useConversationScroll, type VirtualizerScrollBridge } from "@/hooks/community/use-conversation-scroll"
import { useBoundaryLoadingVisible, useSyncScrollRef } from "@/hooks/community/use-boundary-loading-visible"
import { useNeighborhoodPageTrigger } from "@/hooks/community/use-neighborhood-page-trigger"
import { useInitialPositionTransition } from "./initial-position-transition"
import type { ResolvedMessageListProps } from "./message-list-types"
import { hashKey, QueryClientContext } from "@tanstack/react-query"
import { useCanonicalIdentitiesByUserId } from "@/lib/community-db/projections"
import { getCanonicalCommunityChannels } from "@/lib/community-db/sync"
import { useMessageChainFoldPreference } from "@/hooks/community/use-message-chain-fold-preference"
import { useScopedBotAuthorIds } from "@/hooks/community/use-scoped-bot-author-ids"
import { messageRailTailPaddingEnd } from "@/lib/community/navigation/conversation-layout"
import { queryMessageBodyById } from "@/lib/community/navigation/conversation-dom-contract"
import { messageScrollBehavior } from "@/lib/community/messages/message-scroll-behavior"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useOnScopeChange } from "@/hooks/use-deferred-mount"
import { toast } from "sonner"
import { copyTextToClipboard } from "@/lib/clipboard"
import { formatSelectedMessagesForCopy } from "@/lib/community/messages/format-selected-messages"
import { isEventInDesktopSidePane } from "@/contexts/community/desktop-pane-context"
import { useConversationFooterSlot } from "../composer/conversation-footer-shell"

const MAX_REMEMBERED_FOLD_GROUPS = 500
const rememberedPrivateEventGroups = new Set<string>()
const rememberedBotErrorGroups = new Set<string>()
const rememberedMessageChainGroups = new Set<string>()

function readRememberedGroups(store: ReadonlySet<string>, scopeKey: string): ReadonlySet<string> {
  const prefix = `${scopeKey}:`
  const matched = new Set<string>()
  for (const entry of store) {
    if (entry.startsWith(prefix)) matched.add(entry.slice(prefix.length))
  }
  return matched
}

function setRememberedGroup(store: Set<string>, scopeKey: string, groupId: string, expanded: boolean): void {
  const key = `${scopeKey}:${groupId}`
  if (!expanded) {
    store.delete(key)
    return
  }
  store.delete(key)
  store.add(key)
  while (store.size > MAX_REMEMBERED_FOLD_GROUPS) {
    const oldest = store.values().next().value
    if (oldest === undefined) break
    store.delete(oldest)
  }
}

function clearRememberedScope(store: Set<string>, scopeKey: string): void {
  const prefix = `${scopeKey}:`
  for (const entry of [...store]) {
    if (entry.startsWith(prefix)) store.delete(entry)
  }
}

function useRememberedFoldGroups(
  store: Set<string>,
  scopeKey: string,
  autoExpandGroupKey: string | null,
  singleOpen = false,
) {
  const [state, setState] = useState<{
    scopeKey: string
    groups: ReadonlySet<string>
    autoExpandedKey: string | null
  }>(() => ({ scopeKey, groups: readRememberedGroups(store, scopeKey), autoExpandedKey: null }))
  const baseGroups = useMemo(
    () => (state.scopeKey === scopeKey ? state.groups : readRememberedGroups(store, scopeKey)),
    [scopeKey, state, store],
  )
  const autoKey = autoExpandGroupKey ? `${scopeKey}:${autoExpandGroupKey}` : null
  let groups = baseGroups
  if (autoKey && autoExpandGroupKey && state.autoExpandedKey !== autoKey) {
    const next = singleOpen ? new Set<string>() : new Set(baseGroups)
    if (singleOpen) clearRememberedScope(store, scopeKey)
    next.add(autoExpandGroupKey)
    setRememberedGroup(store, scopeKey, autoExpandGroupKey, true)
    groups = next
    setState({ scopeKey, groups: next, autoExpandedKey: autoKey })
  }
  const toggleGroup = useCallback((groupId: string, memberIds?: readonly string[]) => {
    setState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev.groups : readRememberedGroups(store, scopeKey)
      const next = new Set(base)
      const ids = memberIds && memberIds.length > 0 ? memberIds : [groupId]
      if (ids.some((id) => next.has(id))) {
        for (const id of ids) {
          next.delete(id)
          setRememberedGroup(store, scopeKey, id, false)
        }
      } else {
        if (singleOpen) {
          next.clear()
          clearRememberedScope(store, scopeKey)
        }
        next.add(groupId)
        setRememberedGroup(store, scopeKey, groupId, true)
      }
      return { scopeKey, groups: next, autoExpandedKey: prev.scopeKey === scopeKey ? prev.autoExpandedKey : null }
    })
  }, [scopeKey, singleOpen, store])
  const expandGroup = useCallback((groupKey: string) => {
    setState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev.groups : readRememberedGroups(store, scopeKey)
      if (base.has(groupKey) && (!singleOpen || base.size === 1)) {
        return prev.scopeKey === scopeKey ? prev : { scopeKey, groups: base, autoExpandedKey: null }
      }
      const next = singleOpen ? new Set<string>() : new Set(base)
      if (singleOpen) clearRememberedScope(store, scopeKey)
      next.add(groupKey)
      setRememberedGroup(store, scopeKey, groupKey, true)
      return { scopeKey, groups: next, autoExpandedKey: prev.scopeKey === scopeKey ? prev.autoExpandedKey : null }
    })
  }, [scopeKey, singleOpen, store])
  return { groups, toggleGroup, expandGroup }
}

export function useMessageListController({
  channelId,
  messages,
  privateEvents,
  pinnedIds,
  viewerUserId,
  onOpenContextId,
  onOpenContextSeq,
  loading,
  initialLoadError,
  newDividerBefore,
  newBoundary,
  retiredNewTargetId,
  scrollToMessageId,
  initialPositionMessageId,
  positionEntry,
  positionScope,
  positionDataState,
  targetPositionDataState,
  messageWindow,
  messageNeighborhood,
  onReadingMessage,
  onReadingRange,
  active,
  positioningActive,
  initialScrollReady,
  preserveInitialPresentation,
  hasMore,
  historyStartKnown,
  olderLoadError,
  newerLoadError,
  presentPending,
  presentError,
  hasMoreNewer,
  isFetching,
  isFetchingOlder,
  isFetchingNewer,
  onLoadOlder,
  onFillHistory,
  onLoadNewer,
  onJumpToPresent,
  presentVersion,
  presentRequest,
  localSubmitVersion,
  unreadCount,
  resolveUserName,
  onScrollRoot,
  onScrollTargetConsumed,
  onUserTakeover,
  onDelete,
  workAgentRuntime,
  foldMessageChains: foldMessageChainsProp,
  botAuthorIds: botAuthorIdsProp,
}: ResolvedMessageListProps, capsuleHeight = 0, virtualizerBridge?: VirtualizerScrollBridge) {
  const [jumpRevision, setJumpRevision] = useAtom(useCreateAtom(0))
  const [jumped, setJumped] = useAtom(useCreateAtom<string | null>(null))
  const resolvedChannelId = channelId ?? positionScope?.proof.channelId ?? null
  const resolvedViewerId = viewerUserId ?? positionScope?.proof.viewerId
  const scopeKey = hashKey([
    resolvedViewerId ?? null,
    resolvedChannelId,
    positionScope?.tag ?? null,
  ])
  const messagesRef = useLatestRef(messages)
  const createDividerLatch = () => ({
    scopeKey,
    entry: positionEntry,
    initialized: newBoundary !== undefined || newDividerBefore !== undefined,
    target: newBoundary !== undefined ? newBoundary.target?.id ?? null : newDividerBefore ?? null,
  })
  const [dividerLatchState, setDividerLatchState] = useState(createDividerLatch)
  let dividerLatch = dividerLatchState
  if (dividerLatch.scopeKey !== scopeKey || dividerLatch.entry !== positionEntry) {
    dividerLatch = createDividerLatch()
  } else if (!dividerLatch.initialized && newBoundary !== undefined) {
    dividerLatch = {
      ...dividerLatch,
      initialized: true,
      target: newBoundary.target?.id ?? null,
    }
  } else if (dividerLatch.target && dividerLatch.target === retiredNewTargetId) {
    dividerLatch = { ...dividerLatch, target: null }
  }
  if (dividerLatch !== dividerLatchState) setDividerLatchState(dividerLatch)
  const dividerTarget = dividerLatch.initialized
    ? dividerLatch.target ?? undefined
    : newBoundary !== undefined
      ? newBoundary.target?.id
      : newDividerBefore

  const targetRevealId = scrollToMessageId ?? initialPositionMessageId ?? null
  const targetRevealMatchesMutedMsg = Boolean(
    targetRevealId && messages.some((message) => message.id === targetRevealId && Boolean(message.botMemoryUpdate || message.type === "system")),
  )
  const targetRevealMatchesBotError = Boolean(
    targetRevealId && messages.some((message) => message.id === targetRevealId && Boolean(message.botError)),
  )
  const {
    groups: expandedPrivateEventGroups,
    toggleGroup: togglePrivateEventGroup,
    expandGroup: expandPrivateEventGroupKey,
  } = useRememberedFoldGroups(
    rememberedPrivateEventGroups,
    scopeKey,
    targetRevealMatchesMutedMsg && targetRevealId ? `sys:${targetRevealId}` : null,
  )
  const expandPrivateEventGroup = useCallback((messageId: string) => {
    expandPrivateEventGroupKey(`sys:${messageId}`)
  }, [expandPrivateEventGroupKey])
  const {
    groups: effectiveExpandedBotErrorGroups,
    toggleGroup: toggleBotErrorGroup,
    expandGroup: expandBotErrorGroup,
  } = useRememberedFoldGroups(
    rememberedBotErrorGroups,
    scopeKey,
    targetRevealMatchesBotError ? targetRevealId : null,
  )
  const { enabled: storedFoldMessageChains } = useMessageChainFoldPreference(resolvedViewerId)
  const effectiveFoldMessageChains = !workAgentRuntime && (foldMessageChainsProp ?? storedFoldMessageChains)
  const messageAuthorIds = useMemo(() => {
    if (!effectiveFoldMessageChains || botAuthorIdsProp) return []
    let eligibleChatCount = 0
    const ids = new Set<string>()
    for (const message of messages) {
      if (message.type === "chat" && message.authorId && !message.workTurn && !message.botError && !message.botMemoryUpdate) {
        eligibleChatCount += 1
        ids.add(message.authorId)
      }
    }
    return eligibleChatCount >= 3 ? [...ids] : []
  }, [botAuthorIdsProp, effectiveFoldMessageChains, messages])
  const authorProfiles = useCanonicalIdentitiesByUserId(
    messageAuthorIds,
    messageAuthorIds.length > 0,
  )
  const effectiveBotAuthorIds = useScopedBotAuthorIds({
    channelId,
    authorProfiles,
    viewerUserId: resolvedViewerId,
    overrideBotAuthorIds: botAuthorIdsProp,
    enabled: effectiveFoldMessageChains && (Boolean(botAuthorIdsProp?.size) || messageAuthorIds.length > 0),
  })
  const targetRevealMatchesBotChat = Boolean(
    targetRevealId
    && effectiveBotAuthorIds?.size
    && messages.some(
      (message) => message.id === targetRevealId
        && message.type === "chat"
        && Boolean(message.authorId && effectiveBotAuthorIds.has(message.authorId))
        && !message.botError
        && !message.botMemoryUpdate,
    ),
  )
  const {
    groups: expandedMessageChainGroups,
    toggleGroup: toggleMessageChainGroup,
    expandGroup: expandMessageChainGroup,
  } = useRememberedFoldGroups(
    rememberedMessageChainGroups,
    scopeKey,
    targetRevealMatchesBotChat ? targetRevealId : null,
    true,
  )
  const messageChainFoldConfig = useMemo(
    () => (
      effectiveFoldMessageChains && effectiveBotAuthorIds && effectiveBotAuthorIds.size > 0
        ? {
            enabled: true,
            botAuthorIds: effectiveBotAuthorIds,
            expandedGroups: expandedMessageChainGroups,
          }
        : undefined
    ),
    [effectiveBotAuthorIds, effectiveFoldMessageChains, expandedMessageChainGroups],
  )

  const boundaryScrollRef = useRef<HTMLDivElement | null>(null)
  const showOlderLoadingIndicator = useBoundaryLoadingVisible(boundaryScrollRef, !!isFetchingOlder && !historyStartKnown, "older")
  const showNewerLoadingIndicator = useBoundaryLoadingVisible(boundaryScrollRef, !!isFetchingNewer && !!hasMoreNewer, "newer")
  const leadingState: LeadingItemState = historyStartKnown
    ? "hero"
    : (showOlderLoadingIndicator || !!olderLoadError ? "loading" : "hidden")
  const rawItems = useMemo(
    () => flattenMessageItems(
      messages,
      dividerTarget,
      !!hasMore,
      !!hasMoreNewer && (showNewerLoadingIndicator || !!newerLoadError),
      leadingState,
      viewerUserId ?? positionScope?.proof.viewerId,
      expandedPrivateEventGroups,
      privateEvents,
      !!hasMoreNewer,
      effectiveExpandedBotErrorGroups,
      pinnedIds,
      false,
      messageChainFoldConfig,
    ),
    [
      messages,
      dividerTarget,
      hasMore,
      hasMoreNewer,
      showNewerLoadingIndicator,
      newerLoadError,
      leadingState,
      viewerUserId,
      positionScope?.proof.viewerId,
      expandedPrivateEventGroups,
      privateEvents,
      effectiveExpandedBotErrorGroups,
      pinnedIds,
      messageChainFoldConfig,
    ],
  )
  const [firstGroupingState, setFirstGroupingState] = useState<{
    scopeKey: string
    entry: typeof positionEntry
    first: FirstMessageGrouping | null
  }>(() => ({ scopeKey, entry: positionEntry, first: null }))
  const previousFirst =
    firstGroupingState.scopeKey === scopeKey && firstGroupingState.entry === positionEntry
      ? firstGroupingState.first
      : null
  const stabilized = useMemo(
    () => stabilizeFirstRowGrouping(rawItems, previousFirst, dividerTarget),
    [rawItems, previousFirst, dividerTarget],
  )
  const items = stabilized.items
  const itemsRef = useLatestRef(items)
  const lastViewerMessageId = useMemo(() => {
    if (!resolvedViewerId) return null
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i]
      if (item?.kind !== "message") continue
      const message = item.m
      if (
        message.authorId === resolvedViewerId
        && message.type !== "system"
        && !message.deletedAt
        && !message.failed
        && !message.botMemoryUpdate
        && !message.botError
        && !message.workTurn
        && !isWorkAgentApprovalCardMessage(message)
      ) {
        return message.id
      }
    }
    return null
  }, [items, resolvedViewerId])
  if (
    firstGroupingState.scopeKey !== scopeKey
    || firstGroupingState.entry !== positionEntry
    || firstGroupingState.first?.key !== stabilized.firstMessageGrouping?.key
    || firstGroupingState.first?.grouped !== stabilized.firstMessageGrouping?.grouped
  ) {
    setFirstGroupingState({
      scopeKey,
      entry: positionEntry,
      first: stabilized.firstMessageGrouping,
    })
  }

  const footerSlot = useConversationFooterSlot()
  const localSelection = useCreateAtom(false)
  const [selectMode, setSelectMode] = useAtom(footerSlot?.selection ?? localSelection)
  useLayoutEffect(() => () => setSelectMode(false), [setSelectMode])
  const [selectedIds, setSelectedIds] = useAtom(useCreateAtom<Set<string>>(useMemo<Set<string>>(() => new Set<string>(), [])))
  const [shareOpen, setShareOpen] = useAtom(useCreateAtom(false))
  const [forwardOpen, setForwardOpen] = useAtom(useCreateAtom(false))
  const onEnterSelectId = useCallback((id: string) => {
    setSelectMode(true)
    setSelectedIds(new Set([id]))
  }, [setSelectMode, setSelectedIds])
  const onToggleSelectId = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [setSelectedIds])
  const exitSelect = useCallback(() => {
    setSelectMode(false)
    setSelectedIds(new Set<string>())
  }, [setSelectMode, setSelectedIds])
  useEffect(() => {
    if (!selectMode || shareOpen || forwardOpen) return
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return
      if (isEventInDesktopSidePane(event)) return
      event.preventDefault()
      exitSelect()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [exitSelect, forwardOpen, selectMode, shareOpen])
  const selectedMessages = useMemo<RenderMsg[]>(() => {
    if (selectedIds.size === 0) return []
    const picked = items.flatMap((item) => (
      item.kind === "message" && selectedIds.has(item.m.id) ? [item.m] : []
    ))
    let prev: RenderMsg | null = null
    return picked.map((message) => {
      const grouped = !!(
        prev
        && !prev.workTurn
        && !message.workTurn
        && !isApprovalCardMessage(prev)
        && !isApprovalCardMessage(message)
        && !message.replyTo
        && (prev.authorId && message.authorId
          ? prev.authorId === message.authorId
          : prev.authorName === message.authorName)
        && prev.createdAt
        && message.createdAt
        && new Date(message.createdAt).getTime() - new Date(prev.createdAt).getTime() < 7 * 60 * 1000
      )
      prev = message
      return { ...message, grouped }
    })
  }, [items, selectedIds])
  const copySelectedMessages = useCallback(async () => {
    const text = formatSelectedMessagesForCopy(selectedMessages, {
      resolveAuthorName: resolveUserName,
    })
    if (!text) return
    try {
      await copyTextToClipboard(text)
      toast(
        selectedMessages.length === 1
          ? "Copied to clipboard"
          : `Copied ${selectedMessages.length} messages`,
      )
      exitSelect()
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return
      toast.error("Couldn't copy selected messages")
    }
  }, [exitSelect, resolveUserName, selectedMessages])

  const isLoading = (!!loading || !!initialLoadError) && messages.length === 0
  const tailPaddingEnd = messageRailTailPaddingEnd(items.at(-1), capsuleHeight)
  const handleScrollTargetPositioned = useCallback((id: string) => {
    if (messagesRef.current.some((message) => message.id === id && Boolean(message.botError))) {
      expandBotErrorGroup(id)
    } else if (messagesRef.current.some((message) => message.id === id && Boolean(message.botMemoryUpdate || message.type === "system"))) {
      expandPrivateEventGroup(id)
    } else if (itemsRef.current.some((item) => item.kind === "message_chain_fold" && !item.expanded && item.hiddenMessageIds.includes(id))) {
      expandMessageChainGroup(id)
    }
    setJumped(id)
    setJumpRevision((value) => value + 1)
    onScrollTargetConsumed?.(id)
  }, [expandBotErrorGroup, expandMessageChainGroup, expandPrivateEventGroup, itemsRef, messagesRef, onScrollTargetConsumed, setJumpRevision, setJumped])
  const scrollResult = useConversationScroll({
    items,
    messageRows: messages,
    scopeKey,
    trackedMessageId: lastViewerMessageId,
    initialScrollReady,
    ...(preserveInitialPresentation ? { preserveInitialPresentation } : {}),
    ...(onUserTakeover ? { onUserTakeover } : {}),
    scrollToMessageId,
    initialPositionMessageId,
    positionEntry,
    positionScope,
    positionDataState: positionDataState ?? (initialLoadError ? "error" : loading ? "pending" : undefined),
    targetPositionDataState,
    messageWindow,
    onReadingMessage,
    onReadingRange,
    active,
    positioningActive,
    onScrollTargetCancelled: onScrollTargetConsumed,
    onScrollTargetPositioned: handleScrollTargetPositioned,
    hasMoreNewer,
    isFetchingOlder,
    isFetchingNewer,
    presentVersion,
    presentRequest,
    presentPending,
    onJumpToPresent,
    localSubmitVersion,
    hasMoreOlder: hasMore,
    tailPaddingEnd,
    viewportInsetEnd: capsuleHeight,
    virtualizerBridge,
  })
  const {
    scrollRef,
    scrollIndicatorStore,
    scrollBridgeControl,
    scrollToBottom,
    requestPresentPosition,
    jumpTo: jumpToIndex,
    readPositionReady,
    paginationEnabled,
    underfillEnabled,
    paginationRequestPending,
    olderPaginationPending,
    newerPaginationPending,
    captureOlderPageAnchor,
    captureNewerPageAnchor,
    jumpToPresentVisible,
  } = scrollResult
  const initialPosition = useInitialPositionTransition({
    firstWindowReady: !isLoading && (messages.length > 0 || !initialLoadError),
  })

  useSyncScrollRef(boundaryScrollRef, scrollRef)

  useEffect(() => {
    if (!onScrollRoot) return
    onScrollRoot(scrollRef.current)
    return () => onScrollRoot(null)
  }, [onScrollRoot, scrollRef])

  const olderPending = olderPaginationPending ?? paginationRequestPending
  const newerPending = newerPaginationPending ?? paginationRequestPending
  const olderFetching = Boolean(isFetchingOlder || (isFetching && !isFetchingNewer))
  const newerFetching = Boolean(isFetchingNewer || (isFetching && !isFetchingOlder))

  const retryOlder = useNeighborhoodPageTrigger({
    scrollRef,
    count: Math.max(items.length, messages.length),
    enabled: paginationEnabled && !olderPending && !initialLoadError && !!messageNeighborhood,
    hasMore: messageNeighborhood?.older,
    oppositeHasMore: messageNeighborhood?.newer,
    oppositeCursor: messageNeighborhood?.newerCursor,
    atWindowCapacity: messageNeighborhood?.atCapacity,
    headPageKey: messageNeighborhood?.headPageKey,
    tailPageKey: messageNeighborhood?.tailPageKey,
    resetKey: positionEntry,
    isFetching: olderFetching,
    isError: !!olderLoadError,
    onBeforeLoad: captureOlderPageAnchor,
    onLoad: onLoadOlder,
    direction: "older",
    requestKey: messageNeighborhood?.page,
    cursor: messageNeighborhood?.olderCursor,
    windowKey: messageWindow,
    fillViewport: underfillEnabled && !olderPending && !initialLoadError && messageWindow && onFillHistory
      ? { window: messageWindow, load: onFillHistory, cursor: messageNeighborhood?.olderCursor } : undefined,
  })
  const retryNewer = useNeighborhoodPageTrigger({
    scrollRef,
    count: Math.max(items.length, messages.length),
    enabled: paginationEnabled && !newerPending && !initialLoadError && !!messageNeighborhood,
    hasMore: messageNeighborhood?.newer,
    oppositeHasMore: messageNeighborhood?.older,
    oppositeCursor: messageNeighborhood?.olderCursor,
    atWindowCapacity: messageNeighborhood?.atCapacity,
    headPageKey: messageNeighborhood?.headPageKey,
    tailPageKey: messageNeighborhood?.tailPageKey,
    resetKey: positionEntry,
    isFetching: newerFetching,
    isError: !!newerLoadError,
    onBeforeLoad: captureNewerPageAnchor,
    onLoad: onLoadNewer,
    direction: "newer",
    requestKey: messageNeighborhood?.page,
    cursor: messageNeighborhood?.newerCursor,
    windowKey: messageWindow,
  })

  const jumpClearTimerRef = useRef<number | null>(null)
  const jumpVisibilityFrameRef = useRef<number | null>(null)
  const jumpTo = useCallback((id: string, seq?: number, behavior: ScrollBehavior = messageScrollBehavior()) => {
    if (!messagesRef.current.some(message => message.id === id)) {
      if (seq != null && onOpenContextSeq) onOpenContextSeq(seq)
      else onOpenContextId?.(id)
      return
    }
    const containingFold = itemsRef.current.find(
      (item) => (item.kind === "bot_error_fold" || item.kind === "message_chain_fold") && !item.expanded && item.hiddenMessageIds.includes(id),
    )
    if (containingFold?.kind === "bot_error_fold") {
      expandBotErrorGroup(containingFold.groupId)
    } else if (containingFold?.kind === "message_chain_fold") {
      expandMessageChainGroup(containingFold.groupId)
    } else if (messagesRef.current.some((message) => message.id === id && Boolean(message.botMemoryUpdate || message.type === "system"))) {
      expandPrivateEventGroup(id)
    }
    setJumped(id)
    setJumpRevision((value) => value + 1)
    jumpToIndex(id, behavior)
  }, [expandBotErrorGroup, expandMessageChainGroup, expandPrivateEventGroup, itemsRef, messagesRef, onOpenContextId, onOpenContextSeq, jumpToIndex, setJumped, setJumpRevision])
  useEffect(() => {
    if (!jumped) return
    const id = jumped
    let active = true
    if (jumpClearTimerRef.current !== null) clearTimeout(jumpClearTimerRef.current)
    if (jumpVisibilityFrameRef.current !== null) window.cancelAnimationFrame(jumpVisibilityFrameRef.current)
    let attempts = 0
    const armClear = () => {
      if (!active) return
      jumpVisibilityFrameRef.current = null
      const timeout = window.setTimeout(() => {
        if (!active) return
        setJumped((value) => (value === id ? null : value))
        if (jumpClearTimerRef.current === timeout) jumpClearTimerRef.current = null
      }, 1600)
      jumpClearTimerRef.current = timeout
    }
    const waitUntilVisible = () => {
      if (!active) return
      const root = scrollRef.current
      const row = root ? queryMessageBodyById(root, id) : null
      if (root && row) {
        const rootRect = root.getBoundingClientRect()
        const rowRect = row.getBoundingClientRect()
        if (rowRect.bottom > rootRect.top && rowRect.top < rootRect.bottom) {
          armClear()
          return
        }
      }
      attempts += 1
      if (attempts >= 120) {
        armClear()
        return
      }
      jumpVisibilityFrameRef.current = window.requestAnimationFrame(waitUntilVisible)
    }
    jumpVisibilityFrameRef.current = window.requestAnimationFrame(waitUntilVisible)
    return () => {
      active = false
      if (jumpClearTimerRef.current !== null) clearTimeout(jumpClearTimerRef.current)
      if (jumpVisibilityFrameRef.current !== null) window.cancelAnimationFrame(jumpVisibilityFrameRef.current)
    }
  }, [jumped, jumpRevision, scrollRef, setJumped])

  const jumpMode = jumpToPresentVisible
  const jumpToLastViewerMessage = useCallback(() => {
    if (!lastViewerMessageId) return
    jumpTo(lastViewerMessageId, undefined, messageScrollBehavior())
  }, [jumpTo, lastViewerMessageId])
  const jumpToPresent = useCallback(() => {
    requestPresentPosition(onJumpToPresent?.())
  }, [onJumpToPresent, requestPresentPosition])
  const pillOnClick = (jumpMode || !!presentError) && onJumpToPresent ? jumpToPresent : scrollToBottom

  const closeShare = useCallback(() => {
    setShareOpen(false)
    exitSelect()
  }, [exitSelect, setShareOpen])

  const closeForward = useCallback(() => {
    setForwardOpen(false)
    exitSelect()
  }, [exitSelect, setForwardOpen])

  const queryClient = useContext(QueryClientContext)
  const [deletingMessageId, setDeletingMessageId] = useState<string | null>(null)
  const [deletingPending, setDeletingPending] = useState(false)
  const [deletingError, setDeletingError] = useState<string | null>(null)
  useOnScopeChange(scopeKey, () => {
    if (jumpClearTimerRef.current !== null) {
      clearTimeout(jumpClearTimerRef.current)
      jumpClearTimerRef.current = null
    }
    if (jumpVisibilityFrameRef.current !== null) {
      window.cancelAnimationFrame(jumpVisibilityFrameRef.current)
      jumpVisibilityFrameRef.current = null
    }
    setSelectMode(false)
    setSelectedIds(new Set<string>())
    setShareOpen(false)
    setForwardOpen(false)
    setJumped(null)
    setDeletingMessageId(null)
    setDeletingPending(false)
    setDeletingError(null)
  })
  const deletingMessage = useMemo(
    () => (deletingMessageId ? messages.find((message) => message.id === deletingMessageId) ?? null : null),
    [deletingMessageId, messages],
  )
  const deletingMessageHasThread = useMemo(() => {
    if (!deletingMessage) return false
    if (deletingMessage.thread) return true
    if (!queryClient) return false
    return getCanonicalCommunityChannels(queryClient).some(
      (channel) =>
        channel.type === "thread"
        && channel.parentMessageId === deletingMessage.id
        && (!resolvedChannelId || channel.parentChannelId === resolvedChannelId),
    )
  }, [deletingMessage, queryClient, resolvedChannelId])
  const requestDeleteMessage = useCallback((id: string) => {
    setDeletingError(null)
    setDeletingMessageId(id)
  }, [])
  const closeDeleteDialog = useCallback(() => {
    if (deletingPending) return
    setDeletingError(null)
    setDeletingMessageId(null)
  }, [deletingPending])
  const confirmDeleteMessage = useCallback(() => {
    if (!deletingMessageId || !onDelete || deletingPending) return
    setDeletingPending(true)
    setDeletingError(null)
    void onDelete(deletingMessageId).then(
      () => {
        setDeletingPending(false)
        setDeletingMessageId(null)
      },
      (error: unknown) => {
        setDeletingPending(false)
        setDeletingError(error instanceof Error ? error.message : "Failed to delete message")
      },
    )
  }, [deletingMessageId, deletingPending, onDelete])

  return {
    scopeKey,
    items,
    isLoading,
    initialPosition,
    jumped,
    selectMode,
    selectedIds,
    selectedMessages,
    shareOpen,
    setShareOpen,
    forwardOpen,
    setForwardOpen,
    exitSelect,
    copySelectedMessages,
    closeShare,
    closeForward,
    deletingMessage,
    deletingMessageHasThread,
    deletingPending,
    deletingError,
    requestDeleteMessage,
    closeDeleteDialog,
    confirmDeleteMessage,
    onEnterSelectId,
    onToggleSelectId,
    togglePrivateEventGroup,
    toggleBotErrorGroup,
    toggleMessageChainGroup,
    scrollRef,
    scrollIndicatorStore,
    scrollBridgeControl,
    tailPaddingEnd,
    readPositionReady,
    paginationEnabled: paginationEnabled && !paginationRequestPending,
    jumpTo,
    get pillCount() {
      return jumpMode
        ? unreadCount
        : (scrollIndicatorStore ? scrollIndicatorStore.get().belowCount : scrollResult.belowCount)
    },
    pillMode: jumpMode ? "jump" as const : "scroll" as const,
    pillOnClick,
    pillError: !!presentError,
    retryOlder, retryNewer,
    hasLastViewerMessage: Boolean(lastViewerMessageId),
    get myLastMessageDirection(): "above" | "below" | null {
      if (!lastViewerMessageId) return null
      const visibility = scrollIndicatorStore
        ? scrollIndicatorStore.get().trackedMessageVisibility
        : scrollResult.trackedMessageVisibility
      return visibility === "above" || visibility === "below" ? visibility : null
    },
    jumpToLastViewerMessage,
  }
}

export type MessageListController = ReturnType<typeof useMessageListController>
