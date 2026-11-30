import { useCallback, useEffect, useLayoutEffect, type RefObject } from "react"
import type { FlatItem } from "@/lib/community/message-list-items"
import type {
  MessagePositionState,
  MessageRequest,
  MessageRequestResult,
  NewPositionRequest,
  NewPositionResult,
} from "@/lib/community/message-position"
import { withConversationReadDeadline } from "@/lib/community/conversation-read"
import { messageScrollBehavior } from "@/lib/community/message-scroll-behavior"
import {
  captureVisibleAnchor,
  findMessageIndex,
  type ConversationScrollRuntime,
  type NewOperation,
  type PaginationState,
  type PositionOutcome,
  type PresentOperation,
} from "./use-conversation-scroll-geometry"

export function useConversationScrollAsync({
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
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  runtimeRef: RefObject<ConversationScrollRuntime>
  items: FlatItem[]
  messageRows: object | undefined
  newDividerBefore: string | undefined
  initialScrollReady: boolean
  dataState: MessagePositionState
  targetDataState: MessagePositionState
  messageWindow: object | undefined
  visible: boolean
  scrollToMessageId: string | null | undefined
  positionEntry: object | null | undefined
  hasMessages: boolean
  hasMoreNewer: boolean | undefined
  isFetchingOlder: boolean | undefined
  isFetchingNewer: boolean | undefined
  presentVersion: number | undefined
  presentRequest: MessageRequest | null | undefined
  presentPending: boolean | undefined
  onJumpToPresent: (() => MessageRequest | void) | undefined
  localSubmitVersion: number | undefined
  requestRevision: number
  bumpState: () => void
  bumpRequestRevision: () => void
  setOutcomeOnce: (outcome: PositionOutcome) => void
  setPaginationDirection: (direction: "older" | "newer" | null) => void
  writeReadReady: (ready: boolean) => void
  finishNewOp: (result: NewPositionResult) => void
  writeScrollTopInstant: (root: HTMLDivElement, top: number) => void
  writeScrollTopSmooth: (root: HTMLDivElement, top: number, behavior: ScrollBehavior) => void
  syncTailFlags: (root: HTMLDivElement | null) => void
  syncUiSnapshot: (incrementRevision?: boolean, knownBelowCount?: number) => void
  transitionToReadingHistory: (userHandover: boolean, outcome?: PositionOutcome) => void
  settleJumpIfLanded: (allowNotify?: boolean, fromViewportChange?: boolean) => boolean
  scheduleCheck: () => void
}) {
  const requestPresentPosition = useCallback((request?: MessageRequest | void, userInitiated = true) => {
    const ctx = runtimeRef.current.propsRef.current
    if (!ctx.visible) return
    if (request && !request.accepted) return
    finishNewOp("cancelled")
    runtimeRef.current.epochRef.current += 1
    const epoch = runtimeRef.current.epochRef.current
    if (userInitiated) runtimeRef.current.presentOriginEpochRef.current = epoch
    runtimeRef.current.suspendedTailRef.current = null
    runtimeRef.current.initialSettledRef.current = true
    runtimeRef.current.entryResolvedRef.current = true
    writeReadReady(false)
    const op: PresentOperation = { epoch, userInitiated, allowAttachedTail: false, fetchingSeen: false }
    if (request?.accepted) {
      const receipt: NonNullable<PresentOperation["receipt"]> = { before: ctx.messageWindow }
      op.receipt = receipt
      const complete = (result: MessageRequestResult) => {
        if (runtimeRef.current.presentOpRef.current !== op || runtimeRef.current.epochRef.current !== epoch) return
        receipt.result = result
        bumpRequestRevision()
      }
      void request.completed.then(complete, () => complete({ status: "error" }))
    }
    runtimeRef.current.presentOpRef.current = op
    runtimeRef.current.stateRef.current = {
      mode: "jumping-to-target",
      kind: "present",
      targetId: null,
      align: "end",
      behavior: userInitiated ? messageScrollBehavior() : "auto",
      notifyTarget: false,
    }
    bumpState()
  }, [bumpRequestRevision, bumpState, finishNewOp, runtimeRef, writeReadReady])

  useEffect(() => {
    const suspended = runtimeRef.current.suspendedTailRef.current
    if (!visible || !suspended || suspended.entry !== positionEntry || suspended.root !== scrollRef.current
      || runtimeRef.current.stateRef.current.mode === "jumping-to-target" || !onJumpToPresent || !initialScrollReady
      || (!hasMoreNewer && !presentPending) || (dataState !== "ready" && !presentPending)) return
    const req = presentPending ? presentRequest : (!isFetchingNewer && !isFetchingOlder ? onJumpToPresent() : undefined)
    if (req?.accepted) requestPresentPosition(req, false)
  }, [dataState, hasMoreNewer, initialScrollReady, isFetchingNewer, isFetchingOlder, onJumpToPresent, positionEntry, presentPending, presentRequest, requestPresentPosition, runtimeRef, scrollRef, visible])

  useLayoutEffect(() => {
    const target = scrollToMessageId ?? null
    if (runtimeRef.current.newOpRef.current && runtimeRef.current.newOpRef.current.priorTarget === target) return
    if (!visible && target) return
    const changed = runtimeRef.current.targetIntentRef.current !== target
    if (!changed && (!target || runtimeRef.current.positionedTargetRef.current === target
      || (runtimeRef.current.stateRef.current.mode === "jumping-to-target" && runtimeRef.current.stateRef.current.targetId === target && runtimeRef.current.stateRef.current.notifyTarget))) return
    runtimeRef.current.targetIntentRef.current = target
    if (!target) {
      if (runtimeRef.current.stateRef.current.mode === "jumping-to-target" && runtimeRef.current.stateRef.current.kind === "message") {
        transitionToReadingHistory(false, "cancelled")
      }
      runtimeRef.current.positionedTargetRef.current = null
      return
    }
    if (changed) runtimeRef.current.positionedTargetRef.current = null
    if (targetDataState === "pending") {
      if (changed && (runtimeRef.current.entryResolvedRef.current || runtimeRef.current.stateRef.current.mode !== "pinned-to-bottom")) {
        runtimeRef.current.epochRef.current += 1
        writeReadReady(false)
        runtimeRef.current.stateRef.current = { mode: "jumping-to-target", kind: "message", targetId: target, align: "center", behavior: "auto", notifyTarget: true }
        if (initialScrollReady) setOutcomeOnce("cancelled")
        bumpState()
      }
      return
    }
    if (targetDataState === "error" && initialScrollReady && runtimeRef.current.positionOutcomeRef.current === "pending") {
      runtimeRef.current.positionedTargetRef.current = target
      runtimeRef.current.propsRef.current.onScrollTargetCancelled?.(target)
      return
    }
    runtimeRef.current.epochRef.current += 1
    runtimeRef.current.initialSettledRef.current = true
    runtimeRef.current.entryResolvedRef.current = true
    writeReadReady(false)
    runtimeRef.current.stateRef.current = { mode: "jumping-to-target", kind: "message", targetId: target, align: "center", behavior: "auto", notifyTarget: true }
    bumpState()
    scheduleCheck()
  }, [bumpState, initialScrollReady, runtimeRef, scrollRef, scheduleCheck, scrollToMessageId, setOutcomeOnce, targetDataState, transitionToReadingHistory, visible, writeReadReady])

  useLayoutEffect(() => {
    const version = localSubmitVersion ?? 0
    if (version === runtimeRef.current.consumedLocalSubmitVersionRef.current) return
    const accepted = version > runtimeRef.current.consumedLocalSubmitVersionRef.current
    runtimeRef.current.consumedLocalSubmitVersionRef.current = version
    if (!accepted || !visible) return
    if ((hasMoreNewer || isFetchingNewer) && presentRequest !== undefined) {
      if (presentRequest) requestPresentPosition(presentRequest, false)
      else transitionToReadingHistory(false, "cancelled")
      return
    }
    const alreadyPinned = runtimeRef.current.stateRef.current.mode === "pinned-to-bottom"
      && !runtimeRef.current.followSuspendedRef.current
      && !runtimeRef.current.readingNewRef.current
      && runtimeRef.current.initialSettledRef.current
      && runtimeRef.current.readReadyRef.current
      && hasMessages
      && !hasMoreNewer
      && !isFetchingNewer
    runtimeRef.current.epochRef.current += 1
    runtimeRef.current.initialSettledRef.current = true
    runtimeRef.current.entryResolvedRef.current = true
    runtimeRef.current.followSuspendedRef.current = false
    runtimeRef.current.readingNewRef.current = false
    runtimeRef.current.upwardIntentRef.current = false
    runtimeRef.current.presentOriginEpochRef.current = null
    if (alreadyPinned) {
      const root = scrollRef.current
      if (root && root.clientHeight > 0) {
        const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight)
        const activeSmooth = runtimeRef.current.programmaticScrollRef.current
        if (Math.abs(root.scrollTop - maxScroll) > 1
          && (!activeSmooth?.smooth || Math.abs(activeSmooth.target - maxScroll) > 1)) {
          writeScrollTopSmooth(root, maxScroll, messageScrollBehavior())
        }
        syncTailFlags(root)
      } else {
        syncUiSnapshot(false, 0)
      }
      return
    }
    if (hasMessages && !hasMoreNewer && !isFetchingNewer) {
      runtimeRef.current.stateRef.current = { mode: "jumping-to-target", kind: "present", targetId: null, align: "end", behavior: messageScrollBehavior(), notifyTarget: false }
      bumpState()
    } else {
      runtimeRef.current.presentOpRef.current = { epoch: runtimeRef.current.epochRef.current, userInitiated: false, allowAttachedTail: !hasMoreNewer && !isFetchingNewer, fetchingSeen: !!isFetchingNewer }
      runtimeRef.current.stateRef.current = { mode: "jumping-to-target", kind: "present", targetId: null, align: "end", behavior: messageScrollBehavior(), notifyTarget: false }
      bumpState()
    }
  }, [bumpState, hasMessages, hasMoreNewer, isFetchingNewer, localSubmitVersion, presentRequest, requestPresentPosition, runtimeRef, scrollRef, syncTailFlags, syncUiSnapshot, transitionToReadingHistory, visible, writeScrollTopSmooth])

  useLayoutEffect(() => {
    const completedWindow = hasMessages && !hasMoreNewer && !isFetchingNewer
      && !!presentVersion && runtimeRef.current.consumedPresentVersionRef.current !== presentVersion
    if (completedWindow) runtimeRef.current.consumedPresentVersionRef.current = presentVersion
    const op = runtimeRef.current.presentOpRef.current
    if (!op || op.epoch !== runtimeRef.current.epochRef.current) return
    if (op.receipt) {
      const result = op.receipt.result
      if (!result) return
      if (result.status !== "success" || dataState === "error") {
        runtimeRef.current.presentOpRef.current = null
        transitionToReadingHistory(false, "error")
        return
      }
      const windowState = result.windowState?.(messageWindow)
        ?? (messageWindow === result.window ? "ready" : messageWindow === op.receipt.before ? "pending" : "retired")
      if (windowState === "retired") {
        runtimeRef.current.presentOpRef.current = null
        transitionToReadingHistory(false, "cancelled")
        return
      }
      if (windowState === "pending" || dataState === "pending") return
      runtimeRef.current.presentOpRef.current = null
      if (dataState === "empty") {
        transitionToReadingHistory(false, "empty")
        writeReadReady(true)
        return
      }
      settleJumpIfLanded(true)
      return
    }
    if (dataState === "pending") return
    if (isFetchingNewer) {
      op.fetchingSeen = true
      return
    }
    if (op.fetchingSeen && hasMoreNewer) {
      runtimeRef.current.presentOpRef.current = null
      transitionToReadingHistory(false, "cancelled")
      return
    }
    if (!hasMessages || hasMoreNewer) return
    if (!completedWindow && !op.allowAttachedTail) return
    runtimeRef.current.presentOpRef.current = null
    settleJumpIfLanded(true)
  }, [dataState, hasMessages, hasMoreNewer, isFetchingNewer, messageWindow, presentVersion, requestRevision, runtimeRef, scrollRef, settleJumpIfLanded, transitionToReadingHistory, writeReadReady])

  useLayoutEffect(() => {
    const op = runtimeRef.current.newOpRef.current
    if (!op || !op.loaded || targetDataState !== "ready") return
    if (op.id !== newDividerBefore) {
      finishNewOp("missing")
      transitionToReadingHistory(false, "cancelled")
      return
    }
    if (findMessageIndex(items, op.id) !== null) {
      runtimeRef.current.paginationRef.current = null
      setPaginationDirection(null)
      if (runtimeRef.current.stateRef.current.mode !== "jumping-to-target" || runtimeRef.current.stateRef.current.targetId !== op.id) {
        runtimeRef.current.stateRef.current = { mode: "jumping-to-target", kind: "new", targetId: op.id, align: "start", behavior: messageScrollBehavior(), notifyTarget: false }
      }
      settleJumpIfLanded(true)
    } else if (messageWindow === op.window) {
      finishNewOp("missing")
      transitionToReadingHistory(false, "cancelled")
    }
  }, [finishNewOp, items, messageWindow, newDividerBefore, requestRevision, runtimeRef, scrollRef, setPaginationDirection, settleJumpIfLanded, targetDataState, transitionToReadingHistory])

  useLayoutEffect(() => {
    const page = runtimeRef.current.paginationRef.current
    if (!page) return
    const finish = () => {
      runtimeRef.current.paginationRef.current = null
      setPaginationDirection(null)
    }
    if (dataState === "empty" || dataState === "error") { finish(); return }
    const waitingForRows = dataState === "pending" && !(page.fillingViewport && initialScrollReady)
    if (page.receipt) {
      const result = page.receipt.result
      if (!result) return
      if (page.fillingViewport && result.status === "retired") runtimeRef.current.olderFillRetiredRef.current = true
      const windowState = result.status === "success" ? result.windowState?.(messageWindow) : undefined
      if (result.status !== "success" || result.window === page.receipt.before || windowState === "retired") {
        finish()
        return
      }
      const rowsChanged = (messageRows ?? items) !== page.beforeRows
      const windowAdvancedConcurrently = messageWindow !== result.window && messageWindow !== page.receipt.before
      const applyPinTail = () => {
        const root = scrollRef.current
        if (page.pinTail && root && root.clientHeight > 0
          && ((runtimeRef.current.stateRef.current.mode === "pinned-to-bottom" && !runtimeRef.current.followSuspendedRef.current) || runtimeRef.current.suspendedTailRef.current !== null)) {
          runtimeRef.current.stateRef.current = { mode: "pinned-to-bottom" }
          runtimeRef.current.followSuspendedRef.current = false
          writeScrollTopInstant(root, root.scrollHeight - root.clientHeight)
          syncTailFlags(root)
        }
      }
      if (windowAdvancedConcurrently) {
        if (rowsChanged) applyPinTail()
        finish()
        return
      }
      if (messageWindow !== result.window || waitingForRows || !rowsChanged) return
      applyPinTail()
      finish()
      return
    }
    const fetching = page.direction === "older" ? isFetchingOlder : isFetchingNewer
    if (fetching) {
      page.fetchingSeen = true
      return
    }
    if (page.fetchingSeen) finish()
  }, [dataState, initialScrollReady, isFetchingNewer, isFetchingOlder, items, messageRows, messageWindow, requestRevision, runtimeRef, scrollRef, setPaginationDirection, syncTailFlags, writeScrollTopInstant])

  const scrollToBottom = useCallback(() => {
    const ctx = runtimeRef.current.propsRef.current
    if (!ctx.visible) return
    finishNewOp("cancelled")
    runtimeRef.current.epochRef.current += 1
    runtimeRef.current.presentOriginEpochRef.current = runtimeRef.current.epochRef.current
    runtimeRef.current.followSuspendedRef.current = false
    runtimeRef.current.readingNewRef.current = false
    runtimeRef.current.upwardIntentRef.current = false
    runtimeRef.current.initialSettledRef.current = true
    runtimeRef.current.entryResolvedRef.current = true
    runtimeRef.current.stateRef.current = {
      mode: "jumping-to-target",
      kind: "present",
      targetId: null,
      align: "end",
      behavior: messageScrollBehavior(),
      notifyTarget: false,
    }
    settleJumpIfLanded(true)
    bumpState()
  }, [bumpState, finishNewOp, runtimeRef, settleJumpIfLanded])

  const jumpTo = useCallback((messageId: string, behavior: ScrollBehavior = messageScrollBehavior()) => {
    const ctx = runtimeRef.current.propsRef.current
    if (!ctx.visible || findMessageIndex(ctx.items, messageId) === null) return
    finishNewOp("cancelled")
    runtimeRef.current.epochRef.current += 1
    runtimeRef.current.presentOriginEpochRef.current = null
    runtimeRef.current.initialSettledRef.current = true
    runtimeRef.current.entryResolvedRef.current = true
    runtimeRef.current.stateRef.current = {
      mode: "jumping-to-target",
      kind: "message",
      targetId: messageId,
      align: "center",
      behavior: messageScrollBehavior(behavior),
      notifyTarget: false,
    }
    settleJumpIfLanded(true)
    bumpState()
  }, [bumpState, finishNewOp, runtimeRef, settleJumpIfLanded])

  const requestNewPosition = useCallback((id: string, load?: () => MessageRequest): NewPositionRequest => {
    const ctx = runtimeRef.current.propsRef.current
    if (!ctx.visible || ctx.newDividerBefore !== id || runtimeRef.current.newOpRef.current
      || (!load && findMessageIndex(ctx.items, id) === null)) {
      return { accepted: false }
    }
    const wasPinned = runtimeRef.current.stateRef.current.mode === "pinned-to-bottom"
    const wasFollowSuspended = runtimeRef.current.followSuspendedRef.current
    if (wasPinned) {
      const anchor = captureVisibleAnchor(scrollRef.current, ctx.items, ctx.viewportInsetEnd)
      if (anchor) runtimeRef.current.stateRef.current = { mode: "reading-history", ...anchor }
    }
    runtimeRef.current.epochRef.current += 1
    const epoch = runtimeRef.current.epochRef.current
    runtimeRef.current.initialSettledRef.current = true
    runtimeRef.current.entryResolvedRef.current = true
    runtimeRef.current.followSuspendedRef.current = true
    runtimeRef.current.followingTailRef.current = false
    runtimeRef.current.readingTailRef.current = false
    const timeout = new AbortController()
    let finish!: (result: NewPositionResult) => void
    const completed = new Promise<NewPositionResult>((resolve) => {
      finish = (result) => { resolve(result); timeout.abort() }
    })
    const op: NewOperation = {
      epoch,
      id,
      priorTarget: runtimeRef.current.targetIntentRef.current,
      loaded: !load,
      wasPinned,
      wasFollowSuspended,
      finish,
    }
    runtimeRef.current.newOpRef.current = op
    void withConversationReadDeadline(timeout.signal, () => completed).catch(() => {
      if (runtimeRef.current.newOpRef.current === op) transitionToReadingHistory(false, "error")
    })
    try {
      const request = load?.()
      if (request && !request.accepted) {
        finishNewOp("cancelled")
        return { accepted: false }
      }
      if (request?.accepted) {
        op.cancel = request.cancel
        const complete = (result: MessageRequestResult) => {
          if (runtimeRef.current.newOpRef.current !== op || runtimeRef.current.epochRef.current !== epoch) return
          if (result.status === "success") {
            op.loaded = true
            op.window = result.window
            bumpRequestRevision()
          } else {
            finishNewOp(result.status)
            transitionToReadingHistory(false, result.status === "error" ? "error" : "cancelled")
          }
        }
        void request.completed.then(complete, () => complete({ status: "error" }))
      } else {
        bumpRequestRevision()
      }
    } catch {
      transitionToReadingHistory(false, "error")
    }
    return { accepted: true, completed }
  }, [bumpRequestRevision, finishNewOp, runtimeRef, scrollRef, transitionToReadingHistory])

  const capturePageAnchor = useCallback((direction: "older" | "newer", fillingViewport?: boolean) => {
    const ctx = runtimeRef.current.propsRef.current
    if (runtimeRef.current.paginationRef.current || runtimeRef.current.stateRef.current.mode === "jumping-to-target"
      || (direction === "older" && !fillingViewport && runtimeRef.current.olderFillRetiredRef.current)) {
      return false as const
    }
    const root = scrollRef.current
    const resumingPinnedTail = direction === "newer" && runtimeRef.current.suspendedTailRef.current !== null
    const pinTail = (direction === "older" && runtimeRef.current.stateRef.current.mode === "pinned-to-bottom" && !runtimeRef.current.followSuspendedRef.current)
      || (!!fillingViewport && runtimeRef.current.readingTailRef.current)
      || resumingPinnedTail
    if (!pinTail) {
      const anchor = captureVisibleAnchor(root, ctx.items, ctx.viewportInsetEnd)
      if (anchor) {
        runtimeRef.current.stateRef.current = { mode: "reading-history", ...anchor }
      }
      if (direction === "newer" && runtimeRef.current.readReadyRef.current && !runtimeRef.current.suspendedTailRef.current) {
        runtimeRef.current.followSuspendedRef.current = true
        runtimeRef.current.followingTailRef.current = false
        runtimeRef.current.readingTailRef.current = false
      }
    }
    const page: PaginationState = {
      direction,
      beforeRows: ctx.messageRows,
      fillingViewport,
      pinTail,
      fetchingSeen: false,
    }
    runtimeRef.current.paginationRef.current = page
    setPaginationDirection(direction)
    return (request: MessageRequest | void) => {
      if (runtimeRef.current.paginationRef.current !== page || !request) return
      if (!request.accepted) {
        runtimeRef.current.paginationRef.current = null
        setPaginationDirection(null)
        return
      }
      const receipt: NonNullable<PaginationState["receipt"]> = { before: ctx.messageWindow }
      page.receipt = receipt
      const complete = (result: MessageRequestResult) => {
        if (runtimeRef.current.paginationRef.current !== page) return
        receipt.result = result
        bumpRequestRevision()
      }
      void request.completed.then(complete, () => complete({ status: "error" }))
    }
  }, [bumpRequestRevision, runtimeRef, scrollRef, setPaginationDirection])

  const captureOlderPageAnchor = useCallback((fillingViewport?: boolean) => capturePageAnchor("older", fillingViewport), [capturePageAnchor])
  const captureNewerPageAnchor = useCallback(() => capturePageAnchor("newer"), [capturePageAnchor])

  return {
    requestPresentPosition,
    scrollToBottom,
    jumpTo,
    requestNewPosition,
    captureOlderPageAnchor,
    captureNewerPageAnchor,
  }
}
