import { useCallback, useLayoutEffect, type RefObject } from "react"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/conversation-layout"
import {
  MESSAGE_LIST_CONTENT_SELECTOR,
  READ_POSITION_READY_ATTR,
  queryMessageBodyById,
  queryRowByKey,
} from "@/lib/community/conversation-dom-contract"
import type { NewPositionResult } from "@/lib/community/message-position"
import { messageScrollBehavior } from "@/lib/community/message-scroll-behavior"
import {
  captureVisibleAnchor,
  clampScrollTop,
  computeLoadedBelowCount,
  computeNewDividerVisibility,
  computeTargetScrollTop,
  distanceFromEnd,
  findMessageIndex,
  firstMessageKeyOf,
  messageContentBounds,
  resolveViewportResizeAnchor,
  type CapturedAnchor,
  type ConversationScrollRuntime,
  type NewDividerVisibility,
  type PositionOutcome,
} from "./use-conversation-scroll-geometry"

export function useConversationScrollAnchor({
  scrollRef,
  runtimeRef,
  syncUiSnapshot,
  bumpState,
  setNewDividerVisibility,
  setOutcomeOnce,
  setResumeValidated,
  writeReadReady,
  finishNewOp,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  runtimeRef: RefObject<ConversationScrollRuntime>
  syncUiSnapshot: (incrementRevision?: boolean, knownBelowCount?: number) => void
  bumpState: () => void
  setNewDividerVisibility: (visibility: NewDividerVisibility) => void
  setOutcomeOnce: (outcome: PositionOutcome) => void
  setResumeValidated: (validated: boolean) => void
  writeReadReady: (ready: boolean) => void
  finishNewOp: (result: NewPositionResult) => void
}) {
  const writeScrollTopInstant = useCallback((root: HTMLDivElement, top: number) => {
    const clamped = clampScrollTop(root, top)
    if (Math.abs(root.scrollTop - clamped) > 0.5) {
      root.scrollTop = clamped
      runtimeRef.current.programmaticScrollRef.current = { target: root.scrollTop, smooth: false }
    } else if (runtimeRef.current.programmaticScrollRef.current?.smooth) {
      runtimeRef.current.programmaticScrollRef.current = null
    }
    runtimeRef.current.prevGeometryRef.current = {
      clientHeight: root.clientHeight,
      clientWidth: root.clientWidth,
      scrollHeight: root.scrollHeight,
      scrollTop: root.scrollTop,
      tailPaddingEnd: runtimeRef.current.propsRef.current.tailPaddingEnd,
    }
  }, [runtimeRef])

  const writeScrollTopSmooth = useCallback((root: HTMLDivElement, top: number, behavior: ScrollBehavior) => {
    const clamped = clampScrollTop(root, top)
    const effective = messageScrollBehavior(behavior)
    runtimeRef.current.programmaticScrollRef.current = { target: clamped, smooth: effective === "smooth" }
    if (typeof root.scrollTo === "function") {
      root.scrollTo({ top: clamped, behavior: effective })
    } else {
      root.scrollTop = clamped
    }
    runtimeRef.current.prevGeometryRef.current = {
      clientHeight: root.clientHeight,
      clientWidth: root.clientWidth,
      scrollHeight: root.scrollHeight,
      scrollTop: root.scrollTop,
      tailPaddingEnd: runtimeRef.current.propsRef.current.tailPaddingEnd,
    }
  }, [runtimeRef])

  const reportReadingMessage = useCallback((automatic = false, knownAnchor?: CapturedAnchor | null) => {
    const ctx = runtimeRef.current.propsRef.current
    const root = scrollRef.current
    if (!ctx.onReadingMessage || !root || !ctx.visible || !ctx.active
      || ctx.dataState !== "ready" || !runtimeRef.current.readReadyRef.current || runtimeRef.current.stateRef.current.mode === "jumping-to-target") return
    const content = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
    if (content && content.getAttribute(READ_POSITION_READY_ATTR) === "false") return
    const anchor = knownAnchor !== undefined ? knownAnchor : captureVisibleAnchor(root, ctx.items, ctx.viewportInsetEnd)
    if (!anchor?.anchorId) return
    if (automatic) runtimeRef.current.automaticReadingEpochRef.current = runtimeRef.current.epochRef.current
    const last = runtimeRef.current.lastReportedReadingRef.current
    if (last && last.entry === ctx.positionEntry && last.scope === ctx.positionScope && last.window === ctx.messageWindow && last.messageId === anchor.anchorId) return
    if (!automatic) runtimeRef.current.olderFillRetiredRef.current = false
    runtimeRef.current.lastReportedReadingRef.current = { entry: ctx.positionEntry, scope: ctx.positionScope, window: ctx.messageWindow, messageId: anchor.anchorId }
    ctx.onReadingMessage(anchor.anchorId)
  }, [runtimeRef, scrollRef])

  const updateNewDividerVisibility = useCallback((notifyBoundary = true) => {
    const ctx = runtimeRef.current.propsRef.current
    const root = scrollRef.current
    const id = ctx.newDividerBefore
    const next = computeNewDividerVisibility(root, ctx)
    if (runtimeRef.current.dividerVisibilityRef.current !== next) {
      runtimeRef.current.dividerVisibilityRef.current = next
      setNewDividerVisibility(next)
    }
    const epoch = runtimeRef.current.epochRef.current
    if (notifyBoundary && runtimeRef.current.presentOriginEpochRef.current === epoch && runtimeRef.current.stateRef.current.mode !== "jumping-to-target"
      && runtimeRef.current.readReadyRef.current && (next === "above" || next === "below")) {
      runtimeRef.current.presentOriginEpochRef.current = null
    }
    if (notifyBoundary && next === "visible" && id
      && (runtimeRef.current.manualOriginEpochRef.current === epoch || runtimeRef.current.presentOriginEpochRef.current === epoch)
      && runtimeRef.current.stateRef.current.mode !== "jumping-to-target"
      && runtimeRef.current.readReadyRef.current && ctx.active && !ctx.entryChanged
      && typeof document !== "undefined" && document.visibilityState === "visible") {
      runtimeRef.current.presentOriginEpochRef.current = null
      ctx.onNewBoundaryReached?.({ id, entry: ctx.positionEntry, owner: ctx.newBoundaryOwner, epoch })
    }
  }, [runtimeRef, scrollRef, setNewDividerVisibility])

  const syncTailFlags = useCallback((root: HTMLDivElement | null) => {
    const ctx = runtimeRef.current.propsRef.current
    if (!root || root.clientHeight <= 0) return
    const dist = distanceFromEnd(root)
    const below = computeLoadedBelowCount(ctx.items, root, ctx.viewportInsetEnd)
    const pinned = runtimeRef.current.stateRef.current.mode === "pinned-to-bottom" && !ctx.hasMoreNewer && !runtimeRef.current.followSuspendedRef.current
    runtimeRef.current.followingTailRef.current = pinned
    runtimeRef.current.readingTailRef.current = pinned && dist <= CONVERSATION_TAIL_SPACE_PX && below === 0
    syncUiSnapshot(false, below)
  }, [runtimeRef, syncUiSnapshot])

  const transitionToReadingHistory = useCallback((userHandover: boolean, outcome: PositionOutcome = userHandover ? "user-cancelled" : "cancelled") => {
    const root = scrollRef.current
    const ctx = runtimeRef.current.propsRef.current
    const wasJumping = runtimeRef.current.stateRef.current.mode === "jumping-to-target"
    const cancelledTarget = (wasJumping || userHandover) && runtimeRef.current.targetIntentRef.current && runtimeRef.current.positionedTargetRef.current !== runtimeRef.current.targetIntentRef.current
      ? runtimeRef.current.targetIntentRef.current
      : null
    const wasReadable = runtimeRef.current.readReadyRef.current
    finishNewOp(outcome === "error" ? "error" : "cancelled")
    runtimeRef.current.presentOpRef.current = null
    runtimeRef.current.programmaticScrollRef.current = null
    runtimeRef.current.suspendedTailRef.current = null
    runtimeRef.current.epochRef.current += 1
    const anchor = captureVisibleAnchor(root, ctx.items, ctx.viewportInsetEnd)
    runtimeRef.current.stateRef.current = {
      mode: "reading-history",
      anchorId: anchor?.anchorId ?? null,
      anchorKey: anchor?.anchorKey ?? null,
      viewportOffset: anchor?.viewportOffset ?? 0,
      firstMessageKey: anchor?.firstMessageKey ?? firstMessageKeyOf(ctx.items),
    }
    runtimeRef.current.followSuspendedRef.current = true
    runtimeRef.current.followingTailRef.current = false
    runtimeRef.current.readingTailRef.current = false
    runtimeRef.current.initialSettledRef.current = true
    runtimeRef.current.entryResolvedRef.current = true
    runtimeRef.current.positionedTargetRef.current = runtimeRef.current.targetIntentRef.current
    if (userHandover && ctx.active) {
      runtimeRef.current.manualOriginEpochRef.current = runtimeRef.current.epochRef.current
      runtimeRef.current.presentOriginEpochRef.current = null
      if (wasReadable) writeReadReady(true)
      ctx.onUserTakeover?.()
    }
    if (cancelledTarget) ctx.onScrollTargetCancelled?.(cancelledTarget)
    setOutcomeOnce(outcome)
    bumpState()
  }, [bumpState, finishNewOp, runtimeRef, scrollRef, setOutcomeOnce, writeReadReady])

  const settleJumpIfLanded = useCallback((allowNotify = true, fromViewportChange = false) => {
    const root = scrollRef.current
    const ctx = runtimeRef.current.propsRef.current
    const state = runtimeRef.current.stateRef.current
    if (!root || !ctx.visible || state.mode !== "jumping-to-target") return false
    if (root.clientHeight <= 0 || root.clientWidth <= 0) return false
    const targetData = state.kind === "message" || state.kind === "new" ? ctx.targetDataState : ctx.dataState
    if (state.kind === "new" && ctx.newDividerBefore !== state.targetId) {
      finishNewOp("missing")
      transitionToReadingHistory(false, "cancelled")
      return false
    }
    if (targetData === "pending" && !(state.kind === "present" && !runtimeRef.current.initialSettledRef.current && ctx.initialScrollReady)) {
      return false
    }
    if (state.kind !== "present" && state.targetId && findMessageIndex(ctx.items, state.targetId) === null) {
      if (targetData === "ready") {
        if (state.kind === "new") finishNewOp("missing")
        transitionToReadingHistory(false, "cancelled")
      }
      return false
    }
    if (state.notifyTarget && !allowNotify) return false
    const computed = computeTargetScrollTop(root, state.kind, state.targetId, state.align, ctx.viewportInsetEnd)
    if (!computed) return false
    const { top } = computed
    const needsMove = Math.abs(root.scrollTop - top) > 1
    if (needsMove) {
      if (state.behavior === "smooth") {
        const activeSmooth = runtimeRef.current.programmaticScrollRef.current
        if (!activeSmooth?.smooth || fromViewportChange || Math.abs(activeSmooth.target - top) > 1) {
          writeScrollTopSmooth(root, top, "smooth")
        }
      } else {
        writeScrollTopInstant(root, top)
      }
    }
    const landed = Math.abs(root.scrollTop - top) <= 1
    if (!landed) return false
    if (runtimeRef.current.programmaticScrollRef.current?.smooth) {
      root.scrollTop = clampScrollTop(root, top)
    }
    runtimeRef.current.programmaticScrollRef.current = null
    runtimeRef.current.prevGeometryRef.current = {
      clientHeight: root.clientHeight,
      clientWidth: root.clientWidth,
      scrollHeight: root.scrollHeight,
      scrollTop: root.scrollTop,
      tailPaddingEnd: ctx.tailPaddingEnd,
    }
    const wasReadReady = runtimeRef.current.readReadyRef.current
    runtimeRef.current.initialSettledRef.current = true
    runtimeRef.current.entryResolvedRef.current = true
    setOutcomeOnce("success")
    if (state.kind === "present") {
      runtimeRef.current.stateRef.current = { mode: "pinned-to-bottom" }
      runtimeRef.current.followSuspendedRef.current = false
      runtimeRef.current.readingNewRef.current = false
      runtimeRef.current.followingTailRef.current = !ctx.hasMoreNewer
      runtimeRef.current.readingTailRef.current = !ctx.hasMoreNewer && distanceFromEnd(root) <= CONVERSATION_TAIL_SPACE_PX
    } else {
      const anchor = captureVisibleAnchor(root, ctx.items, ctx.viewportInsetEnd)
      runtimeRef.current.stateRef.current = {
        mode: "reading-history",
        anchorId: anchor?.anchorId ?? state.targetId,
        anchorKey: anchor?.anchorKey ?? null,
        viewportOffset: anchor?.viewportOffset ?? 0,
        firstMessageKey: anchor?.firstMessageKey ?? firstMessageKeyOf(ctx.items),
      }
      runtimeRef.current.followSuspendedRef.current = true
      if (state.kind === "new") runtimeRef.current.readingNewRef.current = true
      runtimeRef.current.followingTailRef.current = false
      runtimeRef.current.readingTailRef.current = false
    }
    if (wasReadReady && !needsMove) {
      writeReadReady(true)
    } else {
      runtimeRef.current.pendingReadReadyRef.current = true
      runtimeRef.current.scheduleCheckRef.current()
    }
    setResumeValidated(true)
    if (state.notifyTarget && state.targetId) {
      runtimeRef.current.positionedTargetRef.current = state.targetId
      ctx.onScrollTargetPositioned?.(state.targetId)
    }
    if (state.kind === "new" && runtimeRef.current.newOpRef.current?.id === state.targetId) {
      finishNewOp("success")
    }
    runtimeRef.current.automaticReadingEpochRef.current = null
    updateNewDividerVisibility(true)
    bumpState()
    return true
  }, [bumpState, finishNewOp, runtimeRef, scrollRef, setOutcomeOnce, setResumeValidated, transitionToReadingHistory, updateNewDividerVisibility, writeReadReady, writeScrollTopInstant, writeScrollTopSmooth])

  const compensateAnchor = useCallback((_fromResize = false) => {
    const root = scrollRef.current
    const ctx = runtimeRef.current.propsRef.current
    if (!root || !ctx.visible || root.clientHeight <= 0 || root.clientWidth <= 0) return
    const state = runtimeRef.current.stateRef.current
    const prevGeo = runtimeRef.current.prevGeometryRef.current
    const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight)
    const viewportChanged = !!prevGeo && (
      prevGeo.clientHeight !== root.clientHeight
      || prevGeo.clientWidth !== root.clientWidth
      || prevGeo.tailPaddingEnd !== ctx.tailPaddingEnd
    )

    if (state.mode === "jumping-to-target") {
      if (!runtimeRef.current.presentOpRef.current) settleJumpIfLanded(true, viewportChanged)
      return
    }

    if (state.mode === "pinned-to-bottom") {
      if (ctx.hasMoreNewer && ctx.dataState === "ready" && runtimeRef.current.initialSettledRef.current) return
      if (runtimeRef.current.programmaticScrollRef.current?.smooth && !runtimeRef.current.followSuspendedRef.current) {
        if (viewportChanged) {
          writeScrollTopInstant(root, maxScroll)
        } else if (Math.abs(runtimeRef.current.programmaticScrollRef.current.target - maxScroll) > 1) {
          writeScrollTopSmooth(root, maxScroll, "smooth")
        }
        syncTailFlags(root)
        return
      }
      if (viewportChanged && prevGeo) {
        const resized = resolveViewportResizeAnchor({
          previousClientHeight: prevGeo.clientHeight,
          nextClientHeight: root.clientHeight,
          previousScrollHeight: prevGeo.scrollHeight,
          nextScrollHeight: root.scrollHeight,
          previousScrollTop: prevGeo.scrollTop,
          atBottom: true,
        })
        writeScrollTopInstant(root, resized.scrollTop)
      } else if (!runtimeRef.current.initialSettledRef.current) {
        writeScrollTopInstant(root, maxScroll)
      } else if (!runtimeRef.current.followSuspendedRef.current && (
        !prevGeo
          ? distanceFromEnd(root) > 1
          : prevGeo.scrollHeight !== root.scrollHeight
            || (runtimeRef.current.readingTailRef.current && distanceFromEnd(root) > CONVERSATION_TAIL_SPACE_PX)
            || (runtimeRef.current.suspendedTailRef.current !== null && distanceFromEnd(root) > 1)
      )) {
        writeScrollTopInstant(root, maxScroll)
      }
      syncTailFlags(root)
      return
    }

    const userDragging = Boolean(runtimeRef.current.activeTouchRef.current?.dragged)
      || Array.from(runtimeRef.current.activePointersRef.current.values()).some((pointer) => pointer.dragged)
    if (userDragging) {
      if (!prevGeo || prevGeo.clientHeight !== root.clientHeight || prevGeo.clientWidth !== root.clientWidth) return
      const scrollHeightDelta = root.scrollHeight - prevGeo.scrollHeight
      if (Math.abs(scrollHeightDelta) <= 0.5) return
      const targetEl = (state.anchorId ? queryMessageBodyById(root, state.anchorId) : null)
        ?? (state.anchorKey ? queryRowByKey(root, state.anchorKey) : null)
      if (!targetEl) return
      const rootRect = root.getBoundingClientRect()
      const bounds = state.anchorId ? messageContentBounds(targetEl) : targetEl.getBoundingClientRect()
      if (!bounds || bounds.height <= 0) return
      const currentOffset = bounds.top - rootRect.top
      const userDelta = root.scrollTop - prevGeo.scrollTop
      const layoutDrift = (currentOffset - state.viewportOffset) + userDelta
      if (
        Math.abs(layoutDrift) > 0.5
        && layoutDrift * scrollHeightDelta > 0
        && Math.abs(layoutDrift) <= Math.abs(scrollHeightDelta) + 2
      ) {
        writeScrollTopInstant(root, root.scrollTop + layoutDrift)
        const refreshed = captureVisibleAnchor(root, ctx.items, ctx.viewportInsetEnd)
        if (refreshed) runtimeRef.current.stateRef.current = { mode: "reading-history", ...refreshed }
      }
      return
    }
    const currentFirstKey = firstMessageKeyOf(ctx.items)
    const messagesPrepended = state.firstMessageKey !== null && currentFirstKey !== null && state.firstMessageKey !== currentFirstKey
    const pureVerticalViewportResize = !!prevGeo
      && (prevGeo.clientHeight !== root.clientHeight || prevGeo.tailPaddingEnd !== ctx.tailPaddingEnd)
      && prevGeo.clientWidth === root.clientWidth
      && Math.abs((root.scrollHeight - ctx.tailPaddingEnd) - (prevGeo.scrollHeight - prevGeo.tailPaddingEnd)) <= 1
      && !messagesPrepended
    if (pureVerticalViewportResize && prevGeo) {
      writeScrollTopInstant(root, prevGeo.scrollTop)
      const refreshed = captureVisibleAnchor(root, ctx.items, ctx.viewportInsetEnd)
      if (refreshed) runtimeRef.current.stateRef.current = { mode: "reading-history", ...refreshed }
      return
    }
    const targetEl = (state.anchorId ? queryMessageBodyById(root, state.anchorId) : null)
      ?? (state.anchorKey ? queryRowByKey(root, state.anchorKey) : null)
    if (!targetEl) return
    const rootRect = root.getBoundingClientRect()
    const bounds = state.anchorId ? messageContentBounds(targetEl) : targetEl.getBoundingClientRect()
    if (!bounds || bounds.height <= 0) return
    const currentOffset = bounds.top - rootRect.top
    const drift = currentOffset - state.viewportOffset
    if (Math.abs(drift) > 0.5) {
      const desired = root.scrollTop + drift
      writeScrollTopInstant(root, desired)
      if (Math.abs(root.scrollTop - desired) > 0.5) {
        const refreshed = captureVisibleAnchor(root, ctx.items, ctx.viewportInsetEnd)
        if (refreshed) runtimeRef.current.stateRef.current = { mode: "reading-history", ...refreshed }
      }
    } else {
      runtimeRef.current.prevGeometryRef.current = {
        clientHeight: root.clientHeight,
        clientWidth: root.clientWidth,
        scrollHeight: root.scrollHeight,
        scrollTop: root.scrollTop,
        tailPaddingEnd: ctx.tailPaddingEnd,
      }
    }
    if (messagesPrepended) {
      state.firstMessageKey = currentFirstKey
    }
  }, [runtimeRef, scrollRef, settleJumpIfLanded, syncTailFlags, writeScrollTopInstant, writeScrollTopSmooth])

  const scheduleCheck = useCallback(() => {
    if (runtimeRef.current.rafRef.current !== null) return
    runtimeRef.current.rafRef.current = window.requestAnimationFrame(() => {
      runtimeRef.current.rafRef.current = null
      const hadPendingReadReady = runtimeRef.current.pendingReadReadyRef.current
      compensateAnchor(false)
      if (hadPendingReadReady && runtimeRef.current.pendingReadReadyRef.current) {
        runtimeRef.current.pendingReadReadyRef.current = false
        const ctx = runtimeRef.current.propsRef.current
        if (ctx.dataState !== "error" && (!ctx.scrollToMessageId || runtimeRef.current.positionedTargetRef.current === ctx.scrollToMessageId)) {
          writeReadReady(true)
        }
        syncUiSnapshot(false)
      } else if (runtimeRef.current.pendingReadReadyRef.current && runtimeRef.current.rafRef.current === null) {
        runtimeRef.current.rafRef.current = window.requestAnimationFrame(() => {
          runtimeRef.current.rafRef.current = null
          compensateAnchor(false)
          if (runtimeRef.current.pendingReadReadyRef.current) {
            runtimeRef.current.pendingReadReadyRef.current = false
            const ctx = runtimeRef.current.propsRef.current
            if (ctx.dataState !== "error" && (!ctx.scrollToMessageId || runtimeRef.current.positionedTargetRef.current === ctx.scrollToMessageId)) {
              writeReadReady(true)
            }
            syncUiSnapshot(false)
          }
          updateNewDividerVisibility(true)
        })
      }
      updateNewDividerVisibility(true)
    })
  }, [compensateAnchor, runtimeRef, syncUiSnapshot, updateNewDividerVisibility, writeReadReady])

  useLayoutEffect(() => {
    runtimeRef.current.scheduleCheckRef.current = scheduleCheck
  }, [runtimeRef, scrollRef, scheduleCheck])

  return {
    writeScrollTopInstant,
    writeScrollTopSmooth,
    reportReadingMessage,
    updateNewDividerVisibility,
    syncTailFlags,
    transitionToReadingHistory,
    settleJumpIfLanded,
    compensateAnchor,
    scheduleCheck,
  }
}
