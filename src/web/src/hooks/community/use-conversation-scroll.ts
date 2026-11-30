import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
import type { FlatItem } from "@/lib/community/message-list-items"
import { CONVERSATION_TAIL_SPACE_PX, MESSAGE_RAIL_TAIL_PADDING_END_PX } from "@/lib/community/conversation-layout"
import type { MessagePositionState, MessageRequest, NewPositionResult } from "@/lib/community/message-position"
import type { ConversationListScope } from "@/lib/community/conversation-qualification"
import { messageScrollBehavior } from "@/lib/community/message-scroll-behavior"
import {
  computeLoadedBelowCount,
  distanceFromEnd,
  findMessageIndex,
  findMountScrollTargetIndex,
  firstMessageKeyOf,
  getDocumentVisible,
  getServerDocumentVisible,
  measureMessageRow,
  resolveViewportResizeAnchor,
  subscribeDocumentVisibility,
  type ConversationScrollRuntime,
  type NewDividerVisibility,
  type PositionOutcome,
  type ScrollIndicatorState,
  type ScrollIndicatorStore,
  type ScrollUiState,
} from "./use-conversation-scroll-geometry"
import { useConversationScrollAnchor } from "./use-conversation-scroll-anchor"
import { useConversationScrollAsync } from "./use-conversation-scroll-async"
import { useConversationScrollListeners } from "./use-conversation-scroll-listeners"

export {
  findMessageIndex,
  findMountScrollTargetIndex,
  measureMessageRow,
  resolveViewportResizeAnchor,
  type NewDividerVisibility,
  type PositionOutcome,
  type ScrollIndicatorState,
  type ScrollIndicatorStore,
}

export function useConversationScroll({
  items,
  messageRows,
  newDividerBefore,
  newDividerSeq,
  initialScrollReady,
  preserveInitialPresentation = false,
  positionDataState,
  targetPositionDataState,
  messageWindow,
  active = true,
  positioningActive = active,
  scrollToMessageId,
  initialPositionMessageId,
  positionEntry,
  positionScope,
  onScrollTargetPositioned,
  onScrollTargetCancelled,
  hasMoreNewer,
  isFetchingOlder,
  isFetchingNewer,
  presentVersion,
  presentRequest,
  presentPending,
  onJumpToPresent,
  localSubmitVersion,
  tailPaddingEnd = MESSAGE_RAIL_TAIL_PADDING_END_PX,
  viewportInsetEnd = 0,
  onInitialPositionSettled,
  onUserTakeover,
  newBoundaryOwner,
  onNewBoundaryReached,
  onReadingMessage,
}: {
  items: FlatItem[]
  messageRows?: object
  newDividerBefore?: string
  newDividerSeq?: number
  initialScrollReady: boolean
  preserveInitialPresentation?: boolean
  positionDataState?: MessagePositionState
  targetPositionDataState?: MessagePositionState
  messageWindow?: object
  active?: boolean
  positioningActive?: boolean
  scrollToMessageId?: string | null
  initialPositionMessageId?: string | null
  positionEntry?: object | null
  positionScope?: ConversationListScope
  onScrollTargetPositioned?: (id: string) => void
  onScrollTargetCancelled?: (id: string) => void
  hasMoreOlder?: boolean
  hasMoreNewer?: boolean
  isFetchingOlder?: boolean
  isFetchingNewer?: boolean
  presentVersion?: number
  presentRequest?: MessageRequest | null
  presentPending?: boolean
  onJumpToPresent?: () => MessageRequest | void
  localSubmitVersion?: number
  tailPaddingEnd?: number
  viewportInsetEnd?: number
  onInitialPositionSettled?: (outcome: PositionOutcome) => void
  onUserTakeover?: () => void
  newBoundaryOwner?: object
  onNewBoundaryReached?: (boundary: { id: string; entry: object | null | undefined; owner: object | undefined; epoch: number }) => void
  onReadingMessage?: (messageId: string) => void
}) {
  const documentVisible = useSyncExternalStore(subscribeDocumentVisibility, getDocumentVisible, getServerDocumentVisible)
  const visible = positioningActive && documentVisible

  const hasMessages = items.some((item) => item.kind === "message")
  const dataState: MessagePositionState = positionDataState ?? (initialScrollReady ? (hasMessages ? "ready" : "empty") : "pending")
  const targetDataState: MessagePositionState = targetPositionDataState ?? dataState
  const firstMessageKey = firstMessageKeyOf(items)
  const tailMessageKey = items.findLast((item) => item.kind === "message")?.key

  const [uiStore] = useState(() => createStore<ScrollUiState>({
    committedEntry: positionEntry,
    positionOutcome: "pending",
    readReady: false,
    resumeValidated: true,
    paginationDirection: null,
    stateRevision: 0,
    requestRevision: 0,
    mode: "pinned-to-bottom",
    pendingReadReady: false,
    positionedTarget: null,
    followSuspended: false,
    followingTail: true,
  }))
  const [scrollIndicatorStore] = useState(() => createStore<ScrollIndicatorState>({
    belowCount: 0,
    newDividerVisibility: "pending",
    readingTail: true,
  }))
  const ui = useSelector(uiStore, (state) => state)
  const committedEntry = ui.committedEntry
  const entryChanged = committedEntry !== positionEntry
  const positionOutcome = ui.positionOutcome
  const readReady = ui.readReady
  const resumeValidated = ui.resumeValidated
  const paginationDirection = ui.paginationDirection
  const stateRevision = ui.stateRevision
  const requestRevision = ui.requestRevision

  const scrollRef = useRef<HTMLDivElement>(null)
  const runtimeRef = useRef<ConversationScrollRuntime>({
    propsRef: {
      current: {
        items,
        messageRows: messageRows ?? items,
        dataState,
        targetDataState,
        initialScrollReady,
        preserveInitialPresentation,
        messageWindow,
        hasMoreNewer: !!hasMoreNewer,
        isFetchingOlder: !!isFetchingOlder,
        isFetchingNewer: !!isFetchingNewer,
        visible,
        active,
        entryChanged,
        positionEntry,
        positionScope,
        scrollToMessageId,
        newDividerBefore,
        newDividerSeq,
        newBoundaryOwner,
        viewportInsetEnd,
        tailPaddingEnd,
        onScrollTargetPositioned,
        onScrollTargetCancelled,
        onInitialPositionSettled,
        onUserTakeover,
        onNewBoundaryReached,
        onReadingMessage,
        onJumpToPresent,
        presentPending: !!presentPending,
        presentRequest,
      },
    },
    stateRef: { current: { mode: "pinned-to-bottom" } },
    epochRef: { current: 0 },
    manualOriginEpochRef: { current: null },
    presentOriginEpochRef: { current: null },
    initialSettledRef: { current: false },
    entryResolvedRef: { current: false },
    pendingReadReadyRef: { current: false },
    followSuspendedRef: { current: false },
    readingNewRef: { current: false },
    followingTailRef: { current: true },
    readingTailRef: { current: true },
    upwardIntentRef: { current: false },
    suspendedTailRef: { current: null },
    targetIntentRef: { current: null },
    positionedTargetRef: { current: null },
    presentOpRef: { current: null },
    newOpRef: { current: null },
    paginationRef: { current: null },
    olderFillRetiredRef: { current: false },
    consumedPresentVersionRef: { current: presentVersion ?? 0 },
    consumedLocalSubmitVersionRef: { current: localSubmitVersion ?? 0 },
    prevFirstKeyRef: { current: firstMessageKey },
    prevTailKeyRef: { current: tailMessageKey },
    prevDataStateRef: { current: dataState },
    prevGeometryRef: { current: null },
    programmaticScrollRef: { current: null },
    activeTouchRef: { current: null },
    activePointersRef: { current: new Map() },
    lastReportedReadingRef: { current: null },
    automaticReadingEpochRef: { current: null },
    dividerVisibilityRef: { current: "pending" },
    positionOutcomeRef: { current: "pending" },
    readReadyRef: { current: false },
    rafRef: { current: null },
    scheduleCheckRef: { current: () => {} },
  })

  useLayoutEffect(() => {
    runtimeRef.current.propsRef.current = {
      items,
      messageRows: messageRows ?? items,
      dataState,
      targetDataState,
      initialScrollReady,
      preserveInitialPresentation,
      messageWindow,
      hasMoreNewer: !!hasMoreNewer,
      isFetchingOlder: !!isFetchingOlder,
      isFetchingNewer: !!isFetchingNewer,
      visible,
      active,
      entryChanged,
      positionEntry,
      positionScope,
      scrollToMessageId,
      newDividerBefore,
      newDividerSeq,
      newBoundaryOwner,
      viewportInsetEnd,
      tailPaddingEnd,
      onScrollTargetPositioned,
      onScrollTargetCancelled,
      onInitialPositionSettled,
      onUserTakeover,
      onNewBoundaryReached,
      onReadingMessage,
      onJumpToPresent,
      presentPending: !!presentPending,
      presentRequest,
    }
  }, [
    active,
    dataState,
    entryChanged,
    hasMoreNewer,
    initialScrollReady,
    isFetchingNewer,
    isFetchingOlder,
    items,
    messageRows,
    messageWindow,
    newBoundaryOwner,
    newDividerBefore,
    newDividerSeq,
    onInitialPositionSettled,
    onJumpToPresent,
    onNewBoundaryReached,
    onReadingMessage,
    onScrollTargetCancelled,
    onScrollTargetPositioned,
    onUserTakeover,
    positionEntry,
    positionScope,
    presentPending,
    presentRequest,
    preserveInitialPresentation,
    scrollRef,
    runtimeRef,
    scrollToMessageId,
    tailPaddingEnd,
    targetDataState,
    viewportInsetEnd,
    visible,
  ])

  const syncUiSnapshot = useCallback((incrementRevision = false, knownBelowCount?: number) => {
    const ctx = runtimeRef.current.propsRef.current
    const nextMode = runtimeRef.current.stateRef.current.mode
    const nextPendingReadReady = runtimeRef.current.pendingReadReadyRef.current
    const nextPositionedTarget = runtimeRef.current.positionedTargetRef.current
    const nextFollowSuspended = runtimeRef.current.followSuspendedRef.current
    const nextFollowingTail = runtimeRef.current.followingTailRef.current
    const nextReadingTail = !ctx.hasMoreNewer && !nextFollowSuspended && runtimeRef.current.readingTailRef.current
    const suppressBelowCount = !ctx.hasMoreNewer && (
      (nextMode === "pinned-to-bottom" && !nextFollowSuspended)
      || (nextMode === "jumping-to-target" && runtimeRef.current.stateRef.current.kind === "present")
    )
    const nextBelowCount = suppressBelowCount
      ? 0
      : (knownBelowCount ?? computeLoadedBelowCount(ctx.items, scrollRef.current, ctx.viewportInsetEnd))
    scrollIndicatorStore.setState((current) => (
      current.belowCount === nextBelowCount && current.readingTail === nextReadingTail
        ? current
        : { ...current, belowCount: nextBelowCount, readingTail: nextReadingTail }
    ))
    uiStore.setState((current) => {
      if (
        !incrementRevision
        && current.mode === nextMode
        && current.pendingReadReady === nextPendingReadReady
        && current.positionedTarget === nextPositionedTarget
        && current.followSuspended === nextFollowSuspended
        && current.followingTail === nextFollowingTail
      ) {
        return current
      }
      return {
        ...current,
        stateRevision: incrementRevision ? current.stateRevision + 1 : current.stateRevision,
        mode: nextMode,
        pendingReadReady: nextPendingReadReady,
        positionedTarget: nextPositionedTarget,
        followSuspended: nextFollowSuspended,
        followingTail: nextFollowingTail,
      }
    })
  }, [scrollIndicatorStore, uiStore])

  const bumpState = useCallback(() => syncUiSnapshot(true), [syncUiSnapshot])
  const setCommittedEntry = useCallback((entry: object | null | undefined) => {
    uiStore.setState((current) => (current.committedEntry === entry ? current : { ...current, committedEntry: entry }))
  }, [uiStore])
  const setPositionOutcome = useCallback((outcome: PositionOutcome) => {
    uiStore.setState((current) => (current.positionOutcome === outcome ? current : { ...current, positionOutcome: outcome }))
  }, [uiStore])
  const setReadReady = useCallback((ready: boolean) => {
    uiStore.setState((current) => (current.readReady === ready ? current : { ...current, readReady: ready }))
  }, [uiStore])
  const setResumeValidated = useCallback((validated: boolean) => {
    uiStore.setState((current) => (current.resumeValidated === validated ? current : { ...current, resumeValidated: validated }))
  }, [uiStore])
  const setPaginationDirection = useCallback((direction: "older" | "newer" | null) => {
    uiStore.setState((current) => (current.paginationDirection === direction ? current : { ...current, paginationDirection: direction }))
  }, [uiStore])
  const setNewDividerVisibility = useCallback((visibility: NewDividerVisibility) => {
    scrollIndicatorStore.setState((current) => (current.newDividerVisibility === visibility ? current : { ...current, newDividerVisibility: visibility }))
  }, [scrollIndicatorStore])
  const bumpRequestRevision = useCallback(() => {
    uiStore.setState((current) => ({ ...current, requestRevision: current.requestRevision + 1 }))
  }, [uiStore])

  const setOutcomeOnce = useCallback((outcome: PositionOutcome) => {
    if (runtimeRef.current.positionOutcomeRef.current !== "pending") return
    runtimeRef.current.positionOutcomeRef.current = outcome
    setPositionOutcome(outcome)
    runtimeRef.current.propsRef.current.onInitialPositionSettled?.(outcome)
  }, [setPositionOutcome])

  const writeReadReady = useCallback((ready: boolean) => {
    if (runtimeRef.current.readReadyRef.current === ready) return
    runtimeRef.current.readReadyRef.current = ready
    setReadReady(ready)
  }, [setReadReady])

  const finishNewOp = useCallback((result: NewPositionResult) => {
    const op = runtimeRef.current.newOpRef.current
    if (!op) return
    runtimeRef.current.newOpRef.current = null
    if (result !== "success") {
      op.cancel?.()
      runtimeRef.current.followSuspendedRef.current = op.wasFollowSuspended
      runtimeRef.current.followingTailRef.current = !op.wasFollowSuspended
      if (op.wasPinned) runtimeRef.current.stateRef.current = { mode: "pinned-to-bottom" }
    }
    op.finish(result)
  }, [])

  const {
    writeScrollTopInstant,
    writeScrollTopSmooth,
    reportReadingMessage,
    updateNewDividerVisibility,
    syncTailFlags,
    transitionToReadingHistory,
    settleJumpIfLanded,
    compensateAnchor,
    scheduleCheck,
  } = useConversationScrollAnchor({
    scrollRef,
    runtimeRef,
    syncUiSnapshot,
    bumpState,
    setNewDividerVisibility,
    setOutcomeOnce,
    setResumeValidated,
    writeReadReady,
    finishNewOp,
  })

  useLayoutEffect(() => {
    if (committedEntry === positionEntry) return
    setCommittedEntry(positionEntry)
    runtimeRef.current.olderFillRetiredRef.current = false
    runtimeRef.current.paginationRef.current = null
    setPaginationDirection(null)
    finishNewOp("cancelled")
    runtimeRef.current.presentOpRef.current = null
    runtimeRef.current.suspendedTailRef.current = null
    runtimeRef.current.manualOriginEpochRef.current = null
    runtimeRef.current.presentOriginEpochRef.current = null
    runtimeRef.current.upwardIntentRef.current = false
    runtimeRef.current.targetIntentRef.current = null
    runtimeRef.current.positionedTargetRef.current = null
    runtimeRef.current.lastReportedReadingRef.current = null
    runtimeRef.current.automaticReadingEpochRef.current = null
    runtimeRef.current.consumedPresentVersionRef.current = presentVersion ?? 0
    runtimeRef.current.consumedLocalSubmitVersionRef.current = localSubmitVersion ?? 0
    runtimeRef.current.epochRef.current += 1
    const preserve = preserveInitialPresentation && runtimeRef.current.positionOutcomeRef.current !== "pending"
    if (!preserve) {
      runtimeRef.current.positionOutcomeRef.current = "pending"
      setPositionOutcome("pending")
      runtimeRef.current.initialSettledRef.current = false
      runtimeRef.current.entryResolvedRef.current = false
      runtimeRef.current.pendingReadReadyRef.current = false
      writeReadReady(false)
      runtimeRef.current.stateRef.current = { mode: "pinned-to-bottom" }
      runtimeRef.current.followSuspendedRef.current = false
      runtimeRef.current.readingNewRef.current = false
      runtimeRef.current.followingTailRef.current = true
      runtimeRef.current.readingTailRef.current = true
    } else {
      runtimeRef.current.initialSettledRef.current = true
      runtimeRef.current.entryResolvedRef.current = true
    }
    runtimeRef.current.prevFirstKeyRef.current = firstMessageKey
    runtimeRef.current.prevTailKeyRef.current = tailMessageKey
    bumpState()
  }, [bumpState, committedEntry, finishNewOp, firstMessageKey, localSubmitVersion, positionEntry, preserveInitialPresentation, presentVersion, setCommittedEntry, setPaginationDirection, setPositionOutcome, tailMessageKey, writeReadReady])

  useLayoutEffect(() => {
    const root = scrollRef.current
    if (!visible) {
      if (runtimeRef.current.readReadyRef.current && dataState !== "error" && dataState !== "empty"
        && runtimeRef.current.stateRef.current.mode === "pinned-to-bottom" && runtimeRef.current.followingTailRef.current && !hasMoreNewer && root) {
        runtimeRef.current.suspendedTailRef.current = { epoch: runtimeRef.current.epochRef.current, entry: positionEntry, root }
      } else if (dataState === "error" || dataState === "empty") {
        runtimeRef.current.suspendedTailRef.current = null
      }
      runtimeRef.current.manualOriginEpochRef.current = null
      runtimeRef.current.presentOriginEpochRef.current = null
      setResumeValidated(false)
      runtimeRef.current.paginationRef.current = null
      setPaginationDirection(null)
      if (runtimeRef.current.rafRef.current !== null) {
        window.cancelAnimationFrame(runtimeRef.current.rafRef.current)
        runtimeRef.current.rafRef.current = null
      }
      return
    }
    const suspended = runtimeRef.current.suspendedTailRef.current
    if (suspended) {
      if (suspended.entry !== positionEntry || suspended.root !== root || entryChanged
        || dataState === "error" || dataState === "empty" || runtimeRef.current.stateRef.current.mode !== "pinned-to-bottom") {
        runtimeRef.current.suspendedTailRef.current = null
        setResumeValidated(true)
      } else if (hasMoreNewer || presentPending) {
        setResumeValidated(false)
      } else if (dataState === "ready" && initialScrollReady && hasMessages && !isFetchingNewer && !isFetchingOlder && root && root.clientHeight > 0) {
        runtimeRef.current.suspendedTailRef.current = null
        writeScrollTopInstant(root, root.scrollHeight - root.clientHeight)
        syncTailFlags(root)
        setResumeValidated(true)
        writeReadReady(true)
        updateNewDividerVisibility(false)
      } else if (initialScrollReady && hasMessages && root && root.clientHeight > 0) {
        writeScrollTopInstant(root, root.scrollHeight - root.clientHeight)
        syncTailFlags(root)
        setResumeValidated(false)
      }
    } else {
      setResumeValidated(true)
    }
  }, [dataState, entryChanged, hasMessages, hasMoreNewer, initialScrollReady, isFetchingNewer, isFetchingOlder, positionEntry, presentPending, setPaginationDirection, setResumeValidated, syncTailFlags, updateNewDividerVisibility, visible, writeReadReady, writeScrollTopInstant])

  const {
    requestPresentPosition,
    scrollToBottom,
    jumpTo,
    requestNewPosition,
    captureOlderPageAnchor,
    captureNewerPageAnchor,
  } = useConversationScrollAsync({
    scrollRef,
    runtimeRef,
    items,
    messageRows,
    newDividerBefore,
    initialScrollReady,
    dataState,
    targetDataState,
    messageWindow,
    visible,
    scrollToMessageId,
    positionEntry,
    hasMessages,
    hasMoreNewer,
    isFetchingOlder,
    isFetchingNewer,
    presentVersion,
    presentRequest,
    presentPending,
    onJumpToPresent,
    localSubmitVersion,
    requestRevision,
    bumpState,
    bumpRequestRevision,
    setOutcomeOnce,
    setPaginationDirection,
    writeReadReady,
    finishNewOp,
    writeScrollTopInstant,
    writeScrollTopSmooth,
    syncTailFlags,
    syncUiSnapshot,
    transitionToReadingHistory,
    settleJumpIfLanded,
    scheduleCheck,
  })

  useLayoutEffect(() => {
    const root = scrollRef.current
    const prevFirstKey = runtimeRef.current.prevFirstKeyRef.current
    const prevTailKey = runtimeRef.current.prevTailKeyRef.current
    const prevData = runtimeRef.current.prevDataStateRef.current
    runtimeRef.current.prevFirstKeyRef.current = firstMessageKey
    runtimeRef.current.prevTailKeyRef.current = tailMessageKey
    runtimeRef.current.prevDataStateRef.current = dataState

    if (!visible) return
    const effectiveState = runtimeRef.current.stateRef.current.mode === "jumping-to-target" && (runtimeRef.current.stateRef.current.kind === "message" || runtimeRef.current.stateRef.current.kind === "new")
      ? targetDataState
      : dataState

    if (effectiveState === "error" || effectiveState === "empty") {
      if (effectiveState === "error") {
        runtimeRef.current.pendingReadReadyRef.current = false
        writeReadReady(false)
      }
      if (!runtimeRef.current.initialSettledRef.current || runtimeRef.current.stateRef.current.mode === "jumping-to-target") {
        setOutcomeOnce(effectiveState)
        runtimeRef.current.initialSettledRef.current = true
        runtimeRef.current.entryResolvedRef.current = true
        if (effectiveState === "empty") writeReadReady(true)
        if (runtimeRef.current.stateRef.current.mode === "jumping-to-target") {
          transitionToReadingHistory(false, effectiveState)
        }
      }
      return
    }

    if (!root || root.clientHeight <= 0 || root.clientWidth <= 0) {
      if (hasMessages && (initialScrollReady || dataState === "ready")) scheduleCheck()
      return
    }

    if (!runtimeRef.current.entryResolvedRef.current) {
      if (!initialScrollReady && dataState === "pending") return
      if (!hasMessages) return
      runtimeRef.current.entryResolvedRef.current = true
      if (initialPositionMessageId) {
        runtimeRef.current.stateRef.current = {
          mode: "jumping-to-target",
          kind: "message",
          targetId: initialPositionMessageId,
          align: "center",
          behavior: "auto",
          notifyTarget: false,
        }
        settleJumpIfLanded(true)
        if (runtimeRef.current.pendingReadReadyRef.current) scheduleCheck()
        return
      }
      runtimeRef.current.stateRef.current = { mode: "pinned-to-bottom" }
      writeScrollTopInstant(root, root.scrollHeight - root.clientHeight)
      runtimeRef.current.initialSettledRef.current = true
      runtimeRef.current.followingTailRef.current = !hasMoreNewer
      runtimeRef.current.readingTailRef.current = !hasMoreNewer && distanceFromEnd(root) <= CONVERSATION_TAIL_SPACE_PX
      setOutcomeOnce("success")
      if (!scrollToMessageId) {
        runtimeRef.current.pendingReadReadyRef.current = true
        scheduleCheck()
      }
      updateNewDividerVisibility(false)
      return
    }

    if (runtimeRef.current.stateRef.current.mode === "jumping-to-target") {
      if (!runtimeRef.current.presentOpRef.current) {
        const settled = settleJumpIfLanded(false)
        if (!settled || runtimeRef.current.pendingReadReadyRef.current) scheduleCheck()
      }
      return
    }

    if (runtimeRef.current.stateRef.current.mode === "pinned-to-bottom") {
      const messagesPrepended = firstMessageKey !== null && prevFirstKey !== null && firstMessageKey !== prevFirstKey
      const settledTailAppend = runtimeRef.current.initialSettledRef.current
        && runtimeRef.current.readReadyRef.current
        && dataState === "ready"
        && prevData === "ready"
        && tailMessageKey !== undefined
        && prevTailKey !== undefined
        && tailMessageKey !== prevTailKey
        && !messagesPrepended
        && !hasMoreNewer
        && !isFetchingOlder
        && !isFetchingNewer
        && !runtimeRef.current.paginationRef.current
      if (settledTailAppend) {
        const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight)
        const activeSmooth = runtimeRef.current.programmaticScrollRef.current
        if (!activeSmooth?.smooth || Math.abs(activeSmooth.target - maxScroll) > 1) {
          writeScrollTopSmooth(root, maxScroll, messageScrollBehavior())
        }
        syncTailFlags(root)
      } else {
        compensateAnchor(false)
      }
      if (preserveInitialPresentation && !runtimeRef.current.readReadyRef.current && dataState === "ready" && targetDataState === "ready") {
        writeReadReady(true)
      }
      updateNewDividerVisibility(false)
      return
    }

    if (runtimeRef.current.stateRef.current.mode === "reading-history") {
      compensateAnchor(false)
    }
    if (preserveInitialPresentation && !runtimeRef.current.readReadyRef.current && dataState === "ready" && targetDataState === "ready") {
      writeReadReady(true)
    }
    updateNewDividerVisibility(false)
  }, [
    compensateAnchor,
    dataState,
    firstMessageKey,
    hasMessages,
    hasMoreNewer,
    initialPositionMessageId,
    initialScrollReady,
    isFetchingNewer,
    isFetchingOlder,
    items,
    messageWindow,
    preserveInitialPresentation,
    scrollRef,
    runtimeRef,
    scheduleCheck,
    scrollToMessageId,
    setOutcomeOnce,
    settleJumpIfLanded,
    stateRevision,
    syncTailFlags,
    tailMessageKey,
    tailPaddingEnd,
    targetDataState,
    transitionToReadingHistory,
    updateNewDividerVisibility,
    viewportInsetEnd,
    visible,
    writeReadReady,
    writeScrollTopInstant,
    writeScrollTopSmooth,
  ])

  useConversationScrollListeners({
    scrollRef,
    runtimeRef,
    bumpState,
    compensateAnchor,
    reportReadingMessage,
    settleJumpIfLanded,
    syncTailFlags,
    syncUiSnapshot,
    transitionToReadingHistory,
    updateNewDividerVisibility,
    writeScrollTopInstant,
  })

  useEffect(() => () => {
    finishNewOp("retired")
    if (runtimeRef.current.rafRef.current !== null) {
      window.cancelAnimationFrame(runtimeRef.current.rafRef.current)
      runtimeRef.current.rafRef.current = null
    }
  }, [finishNewOp])

  useLayoutEffect(() => {
    syncUiSnapshot(false)
  }, [dataState, hasMoreNewer, items, scrollToMessageId, stateRevision, syncUiSnapshot, tailPaddingEnd, viewportInsetEnd, visible])

  const awaitingTarget = !!scrollToMessageId && ui.positionedTarget !== scrollToMessageId
  const isSteady = ui.mode !== "jumping-to-target" && positionOutcome !== "pending" && !ui.pendingReadReady
  const effectiveReadPositionReady = active && visible && dataState !== "pending" && dataState !== "error" && resumeValidated && !entryChanged && readReady
  const effectivePaginationEnabled = active && visible && dataState !== "pending" && dataState !== "error" && !entryChanged && isSteady && !awaitingTarget
  const effectiveUnderfillEnabled = active && visible && initialScrollReady && readReady && !entryChanged && isSteady && !awaitingTarget && dataState !== "error"
  const paginationRequestPending = paginationDirection !== null

  useEffect(() => {
    if (!effectiveReadPositionReady || (runtimeRef.current.newOpRef.current && !runtimeRef.current.newOpRef.current.loaded)) return
    if (runtimeRef.current.automaticReadingEpochRef.current === runtimeRef.current.epochRef.current || runtimeRef.current.manualOriginEpochRef.current === runtimeRef.current.epochRef.current) return
    reportReadingMessage(true)
  }, [effectiveReadPositionReady, items, messageWindow, positionEntry, positionOutcome, reportReadingMessage, stateRevision, visible])

  return {
    scrollRef,
    scrollIndicatorStore,
    readPositionReady: effectiveReadPositionReady,
    paginationEnabled: effectivePaginationEnabled,
    underfillEnabled: effectiveUnderfillEnabled,
    paginationRequestPending,
    get belowCount() {
      return scrollIndicatorStore.get().belowCount
    },
    positionOutcome,
    jumpToPresentVisible: !!hasMoreNewer && (dataState === "ready" || ui.followSuspended || !!scrollToMessageId || !!initialPositionMessageId),
    scrollToBottom,
    requestPresentPosition,
    requestNewPosition,
    jumpTo,
    get newDividerVisibility() {
      return scrollIndicatorStore.get().newDividerVisibility
    },
    followingTail: !hasMoreNewer && !ui.followSuspended && ui.followingTail,
    get readingTail() {
      return !hasMoreNewer && !uiStore.get().followSuspended && scrollIndicatorStore.get().readingTail
    },
    captureOlderPageAnchor,
    captureNewerPageAnchor,
  }
}
