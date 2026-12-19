"use client"

import { createStore, useAtom, useCreateAtom, useSelector } from "@tanstack/react-store";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { isApprovalCardMessage, type RenderMsg } from "@/lib/community/models/message"
import { flattenMessageItems, stabilizeFirstRowGrouping, type FirstMessageGrouping, type LeadingItemState } from "@/lib/community/messages/message-list-items"
import { useConversationScroll, type NewDividerVisibility, type VirtualizerScrollBridge } from "@/hooks/community/use-conversation-scroll"
import { useBoundaryLoadingVisible, useSyncScrollRef } from "@/hooks/community/use-boundary-loading-visible"
import { useNeighborhoodPageTrigger } from "@/hooks/community/use-neighborhood-page-trigger"
import { useInitialPositionTransition } from "./initial-position-transition"
import type { ResolvedMessageListProps } from "./message-list-types"
import { hashKey, QueryClientContext } from "@tanstack/react-query"
import { getCanonicalCommunityChannels } from "@/lib/community-db/sync"
import { messageRailTailPaddingEnd } from "@/lib/community/navigation/conversation-layout"
import {
  MESSAGE_ID_SELECTOR,
  findFirstIndexedRowBelow,
  findIndexedRowRange,
  findMessageRowsContainer,
  queryMessageBodyById,
  rowMessageBody,
} from "@/lib/community/navigation/conversation-dom-contract"
import { messageScrollBehavior } from "@/lib/community/messages/message-scroll-behavior"
import { isReadRectVisible } from "@/hooks/community/use-read-observer"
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

function maxMessageSeq(messages: readonly { seq?: number }[], floor: number): number {
  let max = floor
  for (const message of messages) {
    const seq = message.seq ?? 0
    if (seq > max) max = seq
  }
  return max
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
  latestSeq,
  retiredNewTargetId,
  onLoadNewTarget,
  onReadNewBoundary,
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
}: ResolvedMessageListProps, capsuleHeight = 0, virtualizerBridge?: VirtualizerScrollBridge) {
  const [jumpRevision, setJumpRevision] = useAtom(useCreateAtom(0))
  const [jumped, setJumped] = useAtom(useCreateAtom<string | null>(null))
  const resolvedChannelId = channelId ?? positionScope?.proof.channelId ?? null
  const scopeKey = hashKey([
    viewerUserId ?? positionScope?.proof.viewerId ?? null,
    resolvedChannelId,
    positionScope?.tag ?? null,
  ])
  const observedSeq = maxMessageSeq(messages, latestSeq ?? 0)
  const messagesRef = useLatestRef(messages)
  const createLookback = () => ({ owner: {}, scopeKey, entry: positionEntry,
    initialized: newBoundary !== undefined || newDividerBefore !== undefined,
    target: newBoundary !== undefined ? newBoundary.target?.id ?? null : newDividerBefore ?? null,
    targetSeq: newBoundary !== undefined ? newBoundary.target?.seq : messages.find(message => message.id === newDividerBefore)?.seq,
    used: false, pending: false })
  const [lookbackState, setLookback] = useState(createLookback)
  let lookback = lookbackState
  if (lookback.scopeKey !== scopeKey || lookback.entry !== positionEntry) {
    lookback = createLookback()
  } else if (!lookback.initialized && newBoundary !== undefined) {
    lookback = {
      ...lookback,
      initialized: true,
      target: newBoundary.target?.id ?? null,
      targetSeq: newBoundary.target?.seq,
    }
  } else if (lookback.target && lookback.target === retiredNewTargetId) {
    lookback = { ...lookback, target: null, targetSeq: undefined, used: true, pending: false }
  }
  if (lookback !== lookbackState) setLookback(lookback)
  const [lookbackErrorStore] = useState(() => createStore<{ owner: object; error: Error | null; retryNonce: number }>({
    owner: lookback.owner,
    error: null,
    retryNonce: 0,
  }))
  const lookbackErrorState = useSelector(lookbackErrorStore, state => state)
  const lookbackError = lookbackErrorState.owner === lookback.owner ? lookbackErrorState.error : null
  const lookbackRetryNonce = lookbackErrorState.owner === lookback.owner ? lookbackErrorState.retryNonce : 0
  const lookbackSyncRef = useRef<{ owner: object; throughSeq: number; checking: boolean; checkedThrough: number } | null>(null)
  const dividerTarget = lookback.initialized ? lookback.target ?? undefined
    : newBoundary !== undefined ? newBoundary.target?.id : newDividerBefore

  const [expandedPrivateEventState, setExpandedPrivateEventState] = useState<{
    scopeKey: string
    groups: ReadonlySet<string>
    autoExpandedKey: string | null
  }>(() => ({ scopeKey, groups: readRememberedGroups(rememberedPrivateEventGroups, scopeKey), autoExpandedKey: null }))
  const baseExpandedPrivateEventGroups = useMemo(
    () => (expandedPrivateEventState.scopeKey === scopeKey
      ? expandedPrivateEventState.groups
      : readRememberedGroups(rememberedPrivateEventGroups, scopeKey)),
    [expandedPrivateEventState, scopeKey],
  )
  const targetRevealId = scrollToMessageId ?? initialPositionMessageId ?? null
  const targetRevealMatchesMutedMsg = Boolean(
    targetRevealId && messages.some((message) => message.id === targetRevealId && Boolean(message.botMemoryUpdate || message.type === "system")),
  )
  const targetRevealMutedKey = targetRevealMatchesMutedMsg ? `${scopeKey}:${targetRevealId}` : null
  let expandedPrivateEventGroups = baseExpandedPrivateEventGroups
  if (targetRevealMutedKey && targetRevealId && expandedPrivateEventState.autoExpandedKey !== targetRevealMutedKey) {
    const groupKey = `sys:${targetRevealId}`
    const next = new Set(baseExpandedPrivateEventGroups)
    next.add(groupKey)
    setRememberedGroup(rememberedPrivateEventGroups, scopeKey, groupKey, true)
    expandedPrivateEventGroups = next
    setExpandedPrivateEventState({ scopeKey, groups: next, autoExpandedKey: targetRevealMutedKey })
  }
  const togglePrivateEventGroup = useCallback((groupId: string) => {
    setExpandedPrivateEventState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev.groups : readRememberedGroups(rememberedPrivateEventGroups, scopeKey)
      const next = new Set(base)
      const willExpand = !next.has(groupId)
      if (willExpand) next.add(groupId)
      else next.delete(groupId)
      setRememberedGroup(rememberedPrivateEventGroups, scopeKey, groupId, willExpand)
      return { scopeKey, groups: next, autoExpandedKey: prev.scopeKey === scopeKey ? prev.autoExpandedKey : null }
    })
  }, [scopeKey])
  const expandPrivateEventGroup = useCallback((messageId: string) => {
    const groupKey = `sys:${messageId}`
    setExpandedPrivateEventState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev.groups : readRememberedGroups(rememberedPrivateEventGroups, scopeKey)
      if (base.has(groupKey)) return prev.scopeKey === scopeKey ? prev : { scopeKey, groups: base, autoExpandedKey: null }
      const next = new Set(base)
      next.add(groupKey)
      setRememberedGroup(rememberedPrivateEventGroups, scopeKey, groupKey, true)
      return { scopeKey, groups: next, autoExpandedKey: prev.scopeKey === scopeKey ? prev.autoExpandedKey : null }
    })
  }, [scopeKey])

  const [expandedBotErrorState, setExpandedBotErrorState] = useState<{
    scopeKey: string
    groups: ReadonlySet<string>
    autoExpandedKey: string | null
  }>(() => ({
    scopeKey,
    groups: readRememberedGroups(rememberedBotErrorGroups, scopeKey),
    autoExpandedKey: null,
  }))
  const baseExpandedBotErrorGroups = useMemo(
    () => (expandedBotErrorState.scopeKey === scopeKey
      ? expandedBotErrorState.groups
      : readRememberedGroups(rememberedBotErrorGroups, scopeKey)),
    [expandedBotErrorState, scopeKey],
  )
  const targetRevealMatchesBotError = Boolean(
    targetRevealId && messages.some((message) => message.id === targetRevealId && Boolean(message.botError)),
  )
  const targetRevealKey = targetRevealMatchesBotError ? `${scopeKey}:${targetRevealId}` : null
  let effectiveExpandedBotErrorGroups = baseExpandedBotErrorGroups
  if (targetRevealKey && targetRevealId && expandedBotErrorState.autoExpandedKey !== targetRevealKey) {
    const next = new Set(baseExpandedBotErrorGroups)
    next.add(targetRevealId)
    setRememberedGroup(rememberedBotErrorGroups, scopeKey, targetRevealId, true)
    effectiveExpandedBotErrorGroups = next
    setExpandedBotErrorState({ scopeKey, groups: next, autoExpandedKey: targetRevealKey })
  }
  const toggleBotErrorGroup = useCallback((groupId: string, memberIds?: readonly string[]) => {
    setExpandedBotErrorState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev.groups : readRememberedGroups(rememberedBotErrorGroups, scopeKey)
      const next = new Set(base)
      const ids = memberIds && memberIds.length > 0 ? memberIds : [groupId]
      const isCurrentlyExpanded = ids.some((id) => next.has(id))
      if (isCurrentlyExpanded) {
        for (const id of ids) {
          next.delete(id)
          setRememberedGroup(rememberedBotErrorGroups, scopeKey, id, false)
        }
      } else {
        next.add(groupId)
        setRememberedGroup(rememberedBotErrorGroups, scopeKey, groupId, true)
      }
      return {
        scopeKey,
        groups: next,
        autoExpandedKey: prev.scopeKey === scopeKey ? prev.autoExpandedKey : null,
      }
    })
  }, [scopeKey])
  const expandBotErrorGroup = useCallback((anchorId: string) => {
    setExpandedBotErrorState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev.groups : readRememberedGroups(rememberedBotErrorGroups, scopeKey)
      if (base.has(anchorId)) return prev.scopeKey === scopeKey ? prev : { scopeKey, groups: base, autoExpandedKey: null }
      const next = new Set(base)
      next.add(anchorId)
      setRememberedGroup(rememberedBotErrorGroups, scopeKey, anchorId, true)
      return {
        scopeKey,
        groups: next,
        autoExpandedKey: prev.scopeKey === scopeKey ? prev.autoExpandedKey : null,
      }
    })
  }, [scopeKey])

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
    }
    setJumped(id)
    setJumpRevision((value) => value + 1)
    onScrollTargetConsumed?.(id)
  }, [expandBotErrorGroup, expandPrivateEventGroup, messagesRef, onScrollTargetConsumed, setJumpRevision, setJumped])
  const scrollResult = useConversationScroll({
    items,
    messageRows: messages,
    scopeKey,
    newDividerBefore: dividerTarget,
    newDividerSeq: lookback.initialized ? lookback.targetSeq : newBoundary?.target?.seq,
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
    newBoundaryOwner: lookback.owner,
    onNewBoundaryReached: consumeReachedNew,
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
    requestNewPosition,
    jumpToPresentVisible,
  } = scrollResult
  const scrollResultRef = useLatestRef(scrollResult)
  const fallbackReadingTail = scrollIndicatorStore ? undefined : scrollResult.readingTail
  const fallbackNewDividerVisibility = scrollIndicatorStore ? undefined : scrollResult.newDividerVisibility
  const readCurrentReadingTail = useCallback(
    () => (scrollIndicatorStore ? (!hasMoreNewer && scrollIndicatorStore.get().readingTail) : scrollResultRef.current.readingTail),
    [hasMoreNewer, scrollIndicatorStore, scrollResultRef],
  )
  const readCurrentNewDividerVisibility = useCallback(
    (): NewDividerVisibility => (scrollIndicatorStore ? scrollIndicatorStore.get().newDividerVisibility : scrollResultRef.current.newDividerVisibility),
    [scrollIndicatorStore, scrollResultRef],
  )
  const initialPosition = useInitialPositionTransition({
    firstWindowReady: !isLoading && (messages.length > 0 || !initialLoadError),
  })
  function consumeReachedNew(boundary: { id: string; entry: object | null | undefined; owner: object | undefined }): void {
    if (lookback.used || active === false || !readPositionReady || typeof document === "undefined" || document.visibilityState !== "visible"
      || boundary.owner !== lookback.owner || boundary.entry !== positionEntry) return
    lookbackErrorStore.setState(current => current.owner === lookback.owner && current.error ? { ...current, error: null } : current)
    setLookback(current => current.owner === lookback.owner && current.target === boundary.id && !current.used
      ? { ...current, used: true } : current)
  }
  const readVisiblePeerSeq = useCallback(() => {
    const root = scrollRef.current
    if (!root || active === false || !readPositionReady) return 0
    const viewport = root.getBoundingClientRect()
    const viewportBottom = viewport.bottom - capsuleHeight
    const peers = new Map<string, number>()
    for (const message of messagesRef.current) {
      if (message.authorId && message.authorId !== viewerUserId && message.seq) {
        peers.set(message.id, message.seq)
      }
    }
    if (peers.size === 0) return 0
    const viewportHeight = Math.max(0, viewportBottom - viewport.top)
    let through = 0
    const checkBody = (body: HTMLElement) => {
      const seq = peers.get(body.dataset.msgId ?? "")
      if (!seq || seq <= through) return
      const rect = body.getBoundingClientRect()
      const visibleWidth = Math.max(0, Math.min(rect.right, viewport.right) - Math.max(rect.left, viewport.left))
      const visibleHeight = Math.max(0, Math.min(rect.bottom, viewportBottom) - Math.max(rect.top, viewport.top))
      if (isReadRectVisible({
        targetWidth: rect.width,
        targetHeight: rect.height,
        visibleWidth,
        visibleHeight,
        viewportHeight,
      })) through = seq
    }
    const rowsEl = findMessageRowsContainer(root)
    if (rowsEl && rowsEl.children.length > 0) {
      const children = rowsEl.children
      const range = findIndexedRowRange(children)
      if (range) {
        const firstCandidate = findFirstIndexedRowBelow(children, range.firstIdx, range.lastIdx, viewport.top)
        const start = Math.max(range.firstIdx, firstCandidate - 1)
        for (let i = start; i <= range.lastIdx; i++) {
          const wrapper = children[i] as HTMLElement
          const wrapperRect = wrapper.getBoundingClientRect()
          if (wrapperRect.top >= viewportBottom) break
          const body = rowMessageBody(wrapper)
          if (body) checkBody(body)
        }
        return through
      }
    }
    for (const body of root.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR)) {
      checkBody(body)
    }
    return through
  }, [active, capsuleHeight, messagesRef, readPositionReady, scrollRef, viewerUserId])
  const lookbackView = useRef<{ owner: object; throughSeq: number; readingTail: () => boolean; readable: boolean; dividerVisibility: () => NewDividerVisibility; visiblePeerSeq: () => number } | null>(null)
  useLayoutEffect(() => {
    lookbackView.current = { owner: lookback.owner, throughSeq: observedSeq, readingTail: readCurrentReadingTail,
      readable: active !== false && readPositionReady, dividerVisibility: readCurrentNewDividerVisibility, visiblePeerSeq: readVisiblePeerSeq }
    return () => { if (lookbackView.current?.owner === lookback.owner) lookbackView.current = null }
  }, [active, lookback.owner, observedSeq, readCurrentNewDividerVisibility, readCurrentReadingTail, readPositionReady, readVisiblePeerSeq])
  useEffect(() => {
    const runLookbackCheck = () => {
      let sync = lookbackSyncRef.current
      if (!sync || sync.owner !== lookback.owner) {
        sync = { owner: lookback.owner, throughSeq: observedSeq, checking: false, checkedThrough: -1 }
        lookbackSyncRef.current = sync
      }
      if (lookback.target && !lookback.used && observedSeq > sync.throughSeq) {
        sync.throughSeq = observedSeq
      }
      if (!lookback.initialized || lookback.target && !lookback.used || observedSeq <= sync.throughSeq) return
      if (active === false || !readPositionReady || lookback.pending || sync.checking) return
      const currentReadingTail = readCurrentReadingTail()
      const currentNewDividerVisibility = readCurrentNewDividerVisibility()
      const visibleThrough = currentReadingTail ? observedSeq : readVisiblePeerSeq()
      if (visibleThrough > sync.throughSeq) {
        sync.throughSeq = visibleThrough
        lookbackErrorStore.setState(current => current.owner === lookback.owner && current.error ? { ...current, error: null } : current)
        return
      }
      if (lookback.target && lookback.used && currentNewDividerVisibility !== "above" && currentNewDividerVisibility !== "below") return
      if (sync.checkedThrough >= observedSeq || !onReadNewBoundary
        || !messages.some(message => message.authorId && message.authorId !== viewerUserId && (message.seq ?? 0) > sync.throughSeq)) return
      const owner = lookback.owner
      const checkFromSeq = sync.throughSeq
      sync.checking = true
      sync.checkedThrough = observedSeq
      lookbackErrorStore.setState(current => current.owner === owner && current.error ? { ...current, error: null } : current)
      void onReadNewBoundary(checkFromSeq).then(result => {
        const view = lookbackView.current
        const currentSync = lookbackSyncRef.current
        if (!view || view.owner !== owner || !currentSync || currentSync.owner !== owner) return
        currentSync.checking = false
        const visibleAfter = view.visiblePeerSeq()
        if (!result) {
          lookbackErrorStore.setState(current => ({ owner, error: new Error("Could not load New"), retryNonce: current.owner === owner ? current.retryNonce : 0 }))
          return
        }
        if (view.readable && view.readingTail()) {
          currentSync.throughSeq = Math.max(currentSync.throughSeq, result.latestSeq, view.throughSeq)
          return
        }
        if (!result.boundary.target) {
          currentSync.throughSeq = Math.max(currentSync.throughSeq, result.latestSeq)
          return
        }
        if (result.boundary.target.seq <= visibleAfter) {
          currentSync.throughSeq = Math.max(currentSync.throughSeq, visibleAfter)
          currentSync.checkedThrough = -1
          lookbackErrorStore.setState(current => ({
            owner,
            error: null,
            retryNonce: (current.owner === owner ? current.retryNonce : 0) + 1,
          }))
          return
        }
        let retryNeeded = false
        setLookback(current => {
          if (current.owner !== owner) return current
          const dividerVisibility = view.dividerVisibility()
          if (current.target && current.used && dividerVisibility !== "above" && dividerVisibility !== "below") {
            currentSync.checkedThrough = -1
            retryNeeded = true
            return current
          }
          currentSync.throughSeq = Math.max(currentSync.throughSeq, result.latestSeq)
          return { ...current, target: result.boundary.target!.id, targetSeq: result.boundary.target!.seq, used: false }
        })
        if (retryNeeded) {
          lookbackErrorStore.setState(current => ({
            owner,
            error: null,
            retryNonce: (current.owner === owner ? current.retryNonce : 0) + 1,
          }))
        }
      }, error => {
        const currentSync = lookbackSyncRef.current
        if (currentSync && currentSync.owner === owner) currentSync.checking = false
        if (lookbackView.current?.owner === owner) {
          lookbackErrorStore.setState(current => ({
            owner,
            error: error instanceof Error ? error : new Error("Could not load New"),
            retryNonce: current.owner === owner ? current.retryNonce : 0,
          }))
        }
      })
    }
    runLookbackCheck()
    if (!scrollIndicatorStore) return
    const subscription = scrollIndicatorStore.subscribe(runLookbackCheck)
    return () => subscription.unsubscribe()
  }, [active, fallbackNewDividerVisibility, fallbackReadingTail, lookback, lookbackErrorStore, lookbackRetryNonce, messages, observedSeq, onReadNewBoundary, readCurrentNewDividerVisibility, readCurrentReadingTail, readPositionReady, readVisiblePeerSeq, scrollIndicatorStore, viewerUserId])
  const jumpToNew = useCallback(() => {
    const id = lookback.target, owner = lookback.owner
    if (!id || lookback.used || lookback.pending || lookbackView.current?.owner !== owner) return
    const request = requestNewPosition(id, onLoadNewTarget ? () => onLoadNewTarget(id) : undefined)
    if (!request.accepted) return
    lookbackErrorStore.setState(current => current.owner === owner && current.error ? { ...current, error: null } : current)
    setLookback(current => current.owner === owner ? { ...current, pending: true } : current)
    void request.completed.then(result => {
      if (lookbackView.current?.owner !== owner) return
      if (result === "error") {
        lookbackErrorStore.setState(current => ({ owner, error: new Error("Could not jump to New"), retryNonce: current.owner === owner ? current.retryNonce : 0 }))
      } else {
        lookbackErrorStore.setState(current => current.owner === owner && current.error ? { ...current, error: null } : current)
      }
      setLookback(current => current.owner !== owner || current.target !== id ? current : { ...current, pending: false,
        used: result === "success" || result === "missing" || current.used,
        target: result === "missing" ? null : current.target,
        targetSeq: result === "missing" ? undefined : current.targetSeq })
    })
  }, [lookback, lookbackErrorStore, onLoadNewTarget, requestNewPosition])
  const retryNew = useCallback(() => {
    if (lookback.target && !lookback.used) jumpToNew()
    else {
      if (lookbackSyncRef.current?.owner === lookback.owner) lookbackSyncRef.current.checkedThrough = -1
      lookbackErrorStore.setState(current => ({
        owner: lookback.owner,
        error: null,
        retryNonce: (current.owner === lookback.owner ? current.retryNonce : 0) + 1,
      }))
    }
  }, [jumpToNew, lookback.owner, lookback.target, lookback.used, lookbackErrorStore])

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
      (item) => item.kind === "bot_error_fold" && !item.expanded && item.hiddenMessageIds.includes(id),
    )
    if (containingFold?.kind === "bot_error_fold") {
      expandBotErrorGroup(containingFold.groupId)
    } else if (messagesRef.current.some((message) => message.id === id && Boolean(message.botMemoryUpdate || message.type === "system"))) {
      expandPrivateEventGroup(id)
    }
    setJumped(id)
    setJumpRevision((value) => value + 1)
    jumpToIndex(id, behavior)
  }, [expandBotErrorGroup, expandPrivateEventGroup, itemsRef, messagesRef, onOpenContextId, onOpenContextSeq, jumpToIndex, setJumped, setJumpRevision])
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
  const newJumpEligible = !!dividerTarget && !lookback.used
    && (!!onLoadNewTarget || messages.some(message => message.id === dividerTarget))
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
    newJumpEligible,
    get newJumpVisible() {
      return lookback.pending || newJumpEligible && readCurrentNewDividerVisibility() === "above"
    },
    newJumpPending: lookback.pending,
    jumpToNew,
    newLoadError: lookbackError,
    retryNew,
  }
}

export type MessageListController = ReturnType<typeof useMessageListController>
