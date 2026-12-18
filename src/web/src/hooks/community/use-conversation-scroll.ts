import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
import { type FlatItem } from "@/lib/community/messages/message-list-items"
import { CONVERSATION_TAIL_SPACE_PX, MESSAGE_RAIL_TAIL_PADDING_END_PX } from "@/lib/community/navigation/conversation-layout"
import {
  COMPOSER_ACCESSORY_SLOT, COMPOSER_BASE_SELECTOR, CONVERSATION_FOOTER_SELECTOR, CONVERSATION_SURFACE_SELECTOR,
  FOOTER_SELECTION_ACTIVE_ATTR, MESSAGE_LIST_CONTENT_SELECTOR, MESSAGE_ROWS_SELECTOR, MESSAGE_TRAILING_CONTENT_SELECTOR, READ_POSITION_READY_ATTR,
  SELECTION_FOOTER_SLOT, queryMessageBodyById,
} from "@/lib/community/navigation/conversation-dom-contract"
import type { MessagePositionState, MessageRequest, MessageRequestResult, NewPositionRequest, NewPositionResult } from "@/lib/community/messages/message-position"
import type { ConversationListScope } from "@/lib/community/navigation/conversation-qualification"
import { withConversationReadDeadline } from "@/lib/community/navigation/conversation-read"
import { messageScrollBehavior } from "@/lib/community/messages/message-scroll-behavior"
import { useNativeKeyboardSettle } from "@/hooks/use-native-keyboard"
import { capturePreviewReadingAnchor, takePreviewResize } from "./html-preview-reading-anchor"
import {
  PHYSICAL_BOTTOM_TOLERANCE_PX, TOUCH_DRAG_THRESHOLD_PX, WHEEL_UPWARD_THRESHOLD_PX,
  canScrollableDescendantScrollUp, captureAutomaticBridgeAnchor, captureAutomaticBridgeBottomId, captureBottomVisibleMessageId, captureBridgeAnchor, captureVisibleAnchor, computeDragAnchorAdjustment, computeLoadedBelowCount,
  computeNewDividerVisibility, computeTargetScrollTop, distanceFromEnd, findMessageIndex, findMountScrollTargetIndex,
  firstMessageKeyOf, getDocumentVisible, getServerDocumentVisible, isInteractiveKeyboardTarget,
  isInteractiveScrollTarget, measureMessageRow, resolveAnchorBounds, subscribeDocumentVisibility, tryDetachedPureTailAppendGeometry,
  type NewDividerVisibility, type PositionOutcome, type ReadingAnchor, type ReconcileTrigger,
  type ScrollGeometrySnapshot, type ScrollIndicatorState, type ScrollIndicatorStore, type ScrollState,
  type SyncedLayoutSnapshot, type VirtualizerItemBounds, type VirtualizerScrollBridge,
} from "./use-conversation-scroll-geometry"

export {
  findMessageIndex, findMountScrollTargetIndex, measureMessageRow,
  type NewDividerVisibility, type ScrollIndicatorState, type ScrollIndicatorStore, type VirtualizerScrollBridge,
}

export type ScrollBridgeControl = {
  writeFencedScrollTop: (top: number, behavior?: ScrollBehavior) => void
  getMode: () => ScrollState["mode"]
  getAnchorKey: () => string | null
  getAnchorId: () => string | null
  getJumpTargetKey: () => string | null
  notifyTotalSizeChanged: (options?: { defer?: boolean }) => void
  shouldAdjustScrollPositionOnItemSizeChange: (item: VirtualizerItemBounds, delta: number, scrollOffset?: number | null) => boolean
  getPrependPinKey: (visible: boolean, currentFirstKey: string | null) => string | null
  isInitialTailPending?: () => boolean
  onBeforeVirtualizerScroll?: () => void
}

function leadingStateOf(items: FlatItem[]): "hidden" | "loading" | "hero" | null {
  const first = items[0]
  if (first?.kind !== "leading") return null
  if (first.hidden || first.leadingState === "hidden") return "hidden"
  return first.leadingState === "loading" ? "loading" : "hero"
}

const PREVIEW_SCROLL_IDLE_MS = 150
const SMOOTH_IDLE_SNAP_MS = 600
const SMOOTH_HARD_DEADLINE_MS = 1500
const PROGRAMMATIC_FENCE_TOLERANCE_PX = 2
const MAX_JUMP_PASSES = 6

type ConversationScrollInput = {
  items: FlatItem[]
  messageRows?: object
  scopeKey?: string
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
  onReadingRange?: (topMessageId: string, bottomMessageId?: string) => void
  virtualizerBridge?: VirtualizerScrollBridge
}

type ResolvedProps = ConversationScrollInput & {
  messageRows: object
  dataState: MessagePositionState
  targetDataState: MessagePositionState
  preserveInitialPresentation: boolean
  active: boolean
  visible: boolean
  entryChanged: boolean
  hasMoreNewer: boolean
  isFetchingOlder: boolean
  isFetchingNewer: boolean
  presentPending: boolean
  tailPaddingEnd: number
  viewportInsetEnd: number
}

type ActiveDrag = { startY: number; interactive: boolean; draggedUp: boolean; draggedDown: boolean }
type GeometrySnapshot = ScrollGeometrySnapshot
type WriteFence = { top: number; generation: number; at: number; smooth: boolean }
type PaginationOp = { direction: "older" | "newer"; beforeRows: object; fillingViewport?: boolean; pinTail?: boolean; fetchingSeen: boolean; receipt?: { result?: MessageRequestResult; before?: object } }
type NewOp = { epoch: number; id: string; priorTarget: string | null; loaded: boolean; window?: object; prevState: ScrollState; cancel?: () => void; finish: (result: NewPositionResult) => void }
type PresentOp = { epoch: number; userInitiated: boolean; allowAttachedTail: boolean; fetchingSeen: boolean; receipt?: { result?: MessageRequestResult; before?: object } }
type UiSnapshot = {
  committedEntry: object | null | undefined
  committedScopeKey: string | undefined
  positionOutcome: PositionOutcome
  readReady: boolean
  resumeValidated: boolean
  olderPaginationPending: boolean
  newerPaginationPending: boolean
  stateRevision: number
  requestRevision: number
  mode: ScrollState["mode"]
  pendingReadReady: boolean
  positionedTarget: string | null
  olderFillRetired: boolean
}

function createScrollEngine(
  initialProps: ResolvedProps,
  uiStore: ReturnType<typeof createStore<UiSnapshot>>,
  indicatorStore: ScrollIndicatorStore,
) {
  let rootEl: HTMLDivElement | null = null
  const getRoot = () => rootEl
  let props = initialProps
  let state: ScrollState = { mode: "following", tailOffsetPx: 0 }
  let epoch = 0
  let manualOriginEpoch: number | null = null
  let presentOriginEpoch: number | null = null
  let initialSettled = false
  let entryResolved = false
  let pendingInitialResizeSync = false
  let pendingReadReady = false
  let readReady = false
  let positionOutcome: PositionOutcome = "pending"
  let dividerVisibility: NewDividerVisibility = "pending"
  let hiddenResumeFollowing: { entry: object | null | undefined; root: HTMLDivElement } | null = null
  let targetIntent: string | null = null
  let positionedTarget: string | null = null
  let presentOp: PresentOp | null = null
  let newOp: NewOp | null = null
  const paginationByDirection: { older: PaginationOp | null; newer: PaginationOp | null } = { older: null, newer: null }
  let olderFillRetired = false
  let olderFillRetiredWindow: object | undefined = undefined
  let consumedPresentVersion = initialProps.presentVersion ?? 0
  let consumedLocalSubmitVersion = initialProps.localSubmitVersion ?? 0
  let prevFirstKey = firstMessageKeyOf(initialProps.items)
  let prevTailKey = initialProps.items.findLast((item) => item.kind === "message")?.key
  let prevLeadingState = leadingStateOf(initialProps.items)
  let lastGeometry: GeometrySnapshot | null = null
  let writeFence: WriteFence | null = null
  let fenceGeneration = 0
  let fenceClearRaf: number | null = null
  let smoothSnapTimer: ReturnType<typeof setTimeout> | null = null
  let previewAnchor: ReadingAnchor | null = null
  let lastScrollInput = -Infinity
  let activeTouch: ActiveDrag | null = null
  const activePointers = new Map<number, ActiveDrag>()
  let lastReportedReading: { entry: object | null | undefined; scope: ConversationListScope | undefined; window: object | undefined; messageId: string } | null = null
  let lastReportedReadingRange: { entry: object | null | undefined; scope: ConversationListScope | undefined; window: object | undefined; topId: string; bottomId: string } | null = null
  let automaticReadingEpoch: number | null = null
  let rafId: number | null = null
  let scrollBookkeepingRafId: number | null = null
  let scrollBookkeepingNeedsAnchor = false
  let scrollBookkeepingReportReading = false
  let jumpPassCount = 0
  let lastSyncedLayout: SyncedLayoutSnapshot | null = null
  const recordSyncedLayout = (root: HTMLDivElement, firstKey: string | null, tailKey: string | undefined) => {
    if (!props.virtualizerBridge || !entryResolved || (state.mode !== "following" && state.mode !== "detached")) {
      lastSyncedLayout = null
      return
    }
    const totalSize = props.virtualizerBridge.getTotalSize()
    if (totalSize < 0) {
      lastSyncedLayout = null
      return
    }
    lastSyncedLayout = {
      root,
      mode: state.mode,
      itemsLength: props.items.length,
      firstKey,
      tailKey,
      totalSize,
      tailPaddingEnd: props.tailPaddingEnd,
      viewportInsetEnd: props.viewportInsetEnd,
      dataState: props.dataState,
      hasMoreNewer: props.hasMoreNewer,
      newDividerBefore: props.newDividerBefore,
    }
  }

  const cancelScrollBookkeeping = () => {
    if (scrollBookkeepingRafId !== null) {
      window.cancelAnimationFrame(scrollBookkeepingRafId)
      scrollBookkeepingRafId = null
    }
    scrollBookkeepingNeedsAnchor = false
    scrollBookkeepingReportReading = false
  }

  const clearSmoothSnapTimer = () => { if (smoothSnapTimer !== null) { clearTimeout(smoothSnapTimer); smoothSnapTimer = null } }
  const setReadReady = (ready: boolean) => {
    if (readReady === ready) return
    readReady = ready
    uiStore.setState((cur) => (cur.readReady === ready ? cur : { ...cur, readReady: ready }))
  }
  const setResumeValidated = (validated: boolean) => {
    uiStore.setState((cur) => (cur.resumeValidated === validated ? cur : { ...cur, resumeValidated: validated }))
  }
  const setPaginationPending = (direction: "older" | "newer", pending: boolean) => {
    uiStore.setState((cur) => {
      if (direction === "older") {
        return cur.olderPaginationPending === pending ? cur : { ...cur, olderPaginationPending: pending }
      }
      return cur.newerPaginationPending === pending ? cur : { ...cur, newerPaginationPending: pending }
    })
  }
  const clearAllPagination = () => {
    paginationByDirection.older = null
    paginationByDirection.newer = null
    uiStore.setState((cur) => (
      !cur.olderPaginationPending && !cur.newerPaginationPending
        ? cur
        : { ...cur, olderPaginationPending: false, newerPaginationPending: false }
    ))
  }
  const setOlderFillRetired = (next: boolean, retiredWindow?: object) => {
    olderFillRetiredWindow = next ? retiredWindow : undefined
    if (olderFillRetired === next) return
    olderFillRetired = next
    uiStore.setState((cur) => (cur.olderFillRetired === next ? cur : { ...cur, olderFillRetired: next }))
  }
  const bumpRequestRevision = () => uiStore.setState((cur) => ({ ...cur, requestRevision: cur.requestRevision + 1 }))
  const setOutcomeOnce = (outcome: PositionOutcome) => {
    if (positionOutcome !== "pending") return
    positionOutcome = outcome
    uiStore.setState((cur) => (cur.positionOutcome === outcome ? cur : { ...cur, positionOutcome: outcome }))
    props.onInitialPositionSettled?.(outcome)
  }

  const syncIndicators = (incrementRevision = false, knownBelow?: number, knownGeo?: GeometrySnapshot | null) => {
    const readingTail = !props.hasMoreNewer && state.mode === "following"
    const suppressBelow = !props.hasMoreNewer && (state.mode === "following" || (state.mode === "jumping" && state.kind === "present"))
    const belowCount = suppressBelow ? 0 : (knownBelow ?? computeLoadedBelowCount(props.items, getRoot(), props.viewportInsetEnd, props.virtualizerBridge, knownGeo))
    indicatorStore.setState((cur) => (cur.belowCount === belowCount && cur.readingTail === readingTail ? cur : { ...cur, belowCount, readingTail }))
    uiStore.setState((cur) => (
      !incrementRevision && cur.mode === state.mode && cur.pendingReadReady === pendingReadReady && cur.positionedTarget === positionedTarget
        ? cur
        : { ...cur, stateRevision: incrementRevision ? cur.stateRevision + 1 : cur.stateRevision, mode: state.mode, pendingReadReady, positionedTarget }
    ))
  }

  const finishNewOp = (result: NewPositionResult) => {
    const op = newOp
    if (!op) return
    newOp = null
    if (result !== "success") {
      op.cancel?.()
      if (op.prevState.mode === "following") state = { mode: "following", tailOffsetPx: op.prevState.tailOffsetPx }
    }
    op.finish(result)
  }

  const updateNewDividerVisibility = (notifyBoundary = true) => {
    const next = computeNewDividerVisibility(getRoot(), props, props.virtualizerBridge)
    if (dividerVisibility !== next) {
      dividerVisibility = next
      indicatorStore.setState((cur) => (cur.newDividerVisibility === next ? cur : { ...cur, newDividerVisibility: next }))
    }
    if (notifyBoundary && presentOriginEpoch === epoch && state.mode !== "jumping" && readReady && (next === "above" || next === "below")) {
      presentOriginEpoch = null
    }
    if (notifyBoundary && next === "visible" && props.newDividerBefore
      && (manualOriginEpoch === epoch || presentOriginEpoch === epoch)
      && state.mode !== "jumping" && readReady && props.active && !props.entryChanged
      && typeof document !== "undefined" && document.visibilityState === "visible") {
      presentOriginEpoch = null
      props.onNewBoundaryReached?.({ id: props.newDividerBefore, entry: props.positionEntry, owner: props.newBoundaryOwner, epoch })
    }
  }

  const reportReadingMessage = (automatic = false, knownAnchor?: ReadingAnchor | null) => {
    const root = getRoot()
    if ((!props.onReadingMessage && !props.onReadingRange) || !root || !props.visible || !props.active || props.dataState !== "ready" || !readReady || state.mode === "jumping") return
    const content = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
    if (content && content.getAttribute(READ_POSITION_READY_ATTR) === "false") return
    const anchor = knownAnchor !== undefined
      ? knownAnchor
      : (automatic ? captureAutomaticBridgeAnchor(props.items, props.viewportInsetEnd, props.virtualizerBridge, lastGeometry) : null)
        ?? captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
    if (!anchor?.anchorId) return
    if (automatic) automaticReadingEpoch = epoch
    const last = lastReportedReading
    const topChanged = !last || last.entry !== props.positionEntry || last.scope !== props.positionScope
      || last.window !== props.messageWindow || last.messageId !== anchor.anchorId
    if (topChanged) {
      if (!automatic) setOlderFillRetired(false)
      lastReportedReading = { entry: props.positionEntry, scope: props.positionScope, window: props.messageWindow, messageId: anchor.anchorId }
      props.onReadingMessage?.(anchor.anchorId)
    }
    if (props.onReadingRange) {
      const bottomId = captureAutomaticBridgeBottomId(props.items, props.viewportInsetEnd, props.virtualizerBridge, lastGeometry)
        ?? captureBottomVisibleMessageId(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
        ?? anchor.anchorId
      const lastRange = lastReportedReadingRange
      const rangeChanged = !lastRange || lastRange.entry !== props.positionEntry || lastRange.scope !== props.positionScope
        || lastRange.window !== props.messageWindow || lastRange.topId !== anchor.anchorId || lastRange.bottomId !== bottomId
      if (rangeChanged) {
        if (!automatic) setOlderFillRetired(false)
        lastReportedReadingRange = { entry: props.positionEntry, scope: props.positionScope, window: props.messageWindow, topId: anchor.anchorId, bottomId }
        props.onReadingRange(anchor.anchorId, bottomId)
      }
    }
  }

  const detach = (userHandover: boolean, reason: "user" | "new-boundary" | "target" = "user", outcome: PositionOutcome = userHandover ? "user-cancelled" : "cancelled") => {
    const cancelledTarget = (state.mode === "jumping" || userHandover) && targetIntent && positionedTarget !== targetIntent ? targetIntent : null
    const wasReadable = readReady
    clearSmoothSnapTimer()
    jumpPassCount = 0
    finishNewOp(outcome === "error" ? "error" : "cancelled")
    presentOp = null
    writeFence = null
    hiddenResumeFollowing = null
    lastSyncedLayout = null
    epoch += 1
    const nextReason = state.mode === "detached" && state.reason === "new-boundary" && reason === "user" ? "new-boundary" : reason
    scrollBookkeepingNeedsAnchor = false
    state = { mode: "detached", reason: nextReason, anchor: captureVisibleAnchor(getRoot(), props.items, props.viewportInsetEnd, props.virtualizerBridge) }
    initialSettled = true
    entryResolved = true
    pendingInitialResizeSync = false
    positionedTarget = targetIntent
    if (userHandover && props.active) {
      manualOriginEpoch = epoch
      presentOriginEpoch = null
      if (wasReadable) setReadReady(true)
      props.onUserTakeover?.()
    }
    if (cancelledTarget) props.onScrollTargetCancelled?.(cancelledTarget)
    setOutcomeOnce(outcome)
    syncIndicators(true)
  }

  const armSmoothSnap = (jumpEpoch: number, deadlineAt: number) => {
    clearSmoothSnapTimer()
    const remaining = Math.max(0, Math.min(SMOOTH_IDLE_SNAP_MS, deadlineAt - performance.now()))
    smoothSnapTimer = setTimeout(() => {
      smoothSnapTimer = null
      if (epoch === jumpEpoch && state.mode === "jumping") reconcileScroll("jump", { allowNotify: true, forceSnap: true })
    }, remaining)
  }

  const resolveInitialTailEntry = (root: HTMLDivElement, firstKey: string | null, tailKey: string | undefined) => {
    pendingInitialResizeSync = false
    entryResolved = true
    state = { mode: "following", tailOffsetPx: 0 }
    reconcileScroll("layout-append")
    recordSyncedLayout(root, firstKey, tailKey)
    initialSettled = true
    setOutcomeOnce("success")
    if (!props.scrollToMessageId) { pendingReadReady = true; scheduleFrame() }
    updateNewDividerVisibility(false)
  }

  const scheduleFrame = () => {
    if (rafId !== null) return
    rafId = window.requestAnimationFrame(() => {
      rafId = null
      const root = getRoot()
      if (
        pendingInitialResizeSync
        && !entryResolved
        && root
        && props.visible
        && root.clientHeight > 0
        && root.clientWidth > 0
        && !props.initialPositionMessageId
        && !props.scrollToMessageId
      ) {
        const hasMsgs = props.items.some((item) => item.kind === "message")
        if ((props.initialScrollReady || props.dataState !== "pending") && hasMsgs) {
          props.virtualizerBridge?.syncObservedRect?.(root.clientWidth, root.clientHeight)
          resolveInitialTailEntry(root, prevFirstKey, prevTailKey)
          return
        }
      }
      const finishPendingReadReady = () => {
        pendingReadReady = false
        if (props.dataState !== "error" && (!props.scrollToMessageId || positionedTarget === props.scrollToMessageId)) setReadReady(true)
        syncIndicators(false)
      }
      const hadPending = pendingReadReady
      reconcileScroll(state.mode === "jumping" ? "jump" : "content-resize", { allowNotify: true })
      if (hadPending && pendingReadReady) finishPendingReadReady()
      else if (pendingReadReady && rafId === null) {
        rafId = window.requestAnimationFrame(() => {
          rafId = null
          reconcileScroll(state.mode === "jumping" ? "jump" : "content-resize", { allowNotify: true })
          if (pendingReadReady) finishPendingReadReady()
          updateNewDividerVisibility(true)
        })
      }
      updateNewDividerVisibility(true)
    })
  }

  const readGeometry = (root: HTMLDivElement): GeometrySnapshot => ({
    clientHeight: root.clientHeight,
    clientWidth: root.clientWidth,
    scrollHeight: root.scrollHeight,
    scrollTop: root.scrollTop,
    tailPaddingEnd: props.tailPaddingEnd,
  })

  const snapshotGeometry = (root: HTMLDivElement, knownGeo?: GeometrySnapshot) => {
    lastGeometry = knownGeo ?? readGeometry(root)
  }

  const isUpwardScrollAwayFromTail = (root: HTMLDivElement, prevGeo: GeometrySnapshot | null, knownGeo?: GeometrySnapshot): boolean => {
    if (!initialSettled || hiddenResumeFollowing !== null || !prevGeo) return false
    const geo = knownGeo ?? readGeometry(root)
    if (writeFence && (writeFence.smooth || Math.abs(geo.scrollTop - writeFence.top) <= PROGRAMMATIC_FENCE_TOLERANCE_PX)) return false
    const dist = Math.max(0, geo.scrollHeight - geo.clientHeight - geo.scrollTop)
    return (
      prevGeo.clientHeight === geo.clientHeight
      && prevGeo.clientWidth === geo.clientWidth
      && prevGeo.tailPaddingEnd === props.tailPaddingEnd
      && geo.scrollHeight > geo.clientHeight + 1
      && geo.scrollTop < prevGeo.scrollTop - 0.5
      && dist > CONVERSATION_TAIL_SPACE_PX
    )
  }

  const writeScrollTopToRoot = (root: HTMLDivElement, top: number, smooth: boolean, syncVirtualizer: boolean, knownGeo?: GeometrySnapshot) => {
    const geo = knownGeo ?? readGeometry(root)
    const clamped = Math.max(0, Math.min(top, Math.max(0, geo.scrollHeight - geo.clientHeight)))
    if (smooth) {
      const effective = messageScrollBehavior("smooth")
      fenceGeneration += 1
      writeFence = { top: clamped, generation: fenceGeneration, at: performance.now(), smooth: effective === "smooth" }
      if (typeof root.scrollTo === "function") root.scrollTo({ top: clamped, behavior: effective })
      else root.scrollTop = clamped
      const writtenTop = root.scrollTop
      if (syncVirtualizer && (effective !== "smooth" || Math.abs(writtenTop - clamped) <= 1)) {
        props.virtualizerBridge?.syncScrollOffset(writtenTop)
      }
      lastGeometry = { ...geo, scrollTop: writtenTop }
      return
    }
    if (Math.abs(geo.scrollTop - clamped) > 0.5) {
      if (writeFence?.smooth && typeof root.scrollTo === "function") root.scrollTo({ top: clamped, behavior: "instant" })
      if (Math.abs(root.scrollTop - clamped) > 0.5) root.scrollTop = clamped
      const writtenTop = root.scrollTop
      fenceGeneration += 1
      const gen = fenceGeneration
      writeFence = { top: writtenTop, generation: gen, at: performance.now(), smooth: false }
      if (fenceClearRaf !== null) window.cancelAnimationFrame(fenceClearRaf)
      fenceClearRaf = window.requestAnimationFrame(() => {
        fenceClearRaf = null
        if (writeFence?.generation === gen && !writeFence.smooth) writeFence = null
      })
      if (syncVirtualizer) props.virtualizerBridge?.syncScrollOffset(writtenTop)
      lastGeometry = { ...geo, scrollTop: writtenTop }
      return
    }
    if (writeFence?.smooth) writeFence = null
    lastGeometry = geo
  }

  const reconcileScroll = (trigger: ReconcileTrigger, opts?: { allowNotify?: boolean; forceSnap?: boolean; deltaInsetPx?: number; prefixShifted?: boolean; knownGeo?: GeometrySnapshot }): boolean => {
    const root = getRoot()
    if (!root || !props.visible) return false
    const geo = opts?.knownGeo ?? readGeometry(root)
    if (geo.clientHeight <= 0 || geo.clientWidth <= 0) return false

    const writeScrollTop = (top: number, smooth: boolean) => writeScrollTopToRoot(root, top, smooth, true, geo)

    const maxScroll = Math.max(0, geo.scrollHeight - geo.clientHeight)
    const prevGeo = lastGeometry

    if (state.mode === "jumping") {
      if (presentOp) return false
      const targetData = state.kind === "message" || state.kind === "new" ? props.targetDataState : props.dataState
      if (state.kind === "new" && props.newDividerBefore !== state.targetId) { finishNewOp("missing"); detach(false, "user", "cancelled"); return false }
      if (targetData === "pending" && !((state.kind === "present" || state.kind === "initial") && !initialSettled && props.initialScrollReady)) return false
      if (state.kind !== "present" && state.kind !== "initial" && state.targetId && findMessageIndex(props.items, state.targetId) === null) {
        if (targetData === "ready") { if (state.kind === "new") finishNewOp("missing"); detach(false, "user", "cancelled") }
        return false
      }
      if (state.notifyTarget && opts?.allowNotify === false) return false
      const computed = computeTargetScrollTop(root, state.kind, state.targetId, state.align, props.viewportInsetEnd, props.items, props.virtualizerBridge)
      if (!computed) return false
      const { top, estimated } = computed
      const snappedFromSmooth = Boolean(opts?.forceSnap && writeFence?.smooth)
      const needsMove = Math.abs(root.scrollTop - top) > 1
      const useSmooth = state.behavior === "smooth" && !opts?.forceSnap && messageScrollBehavior("smooth") === "smooth"
      if (needsMove) {
        if (useSmooth) {
          const resized = trigger === "viewport-resize" || trigger === "footer-resize"
          if (!writeFence?.smooth || resized || Math.abs(writeFence.top - top) > 1) {
            state.deadlineAt = performance.now() + SMOOTH_HARD_DEADLINE_MS; writeScrollTop(top, true); armSmoothSnap(epoch, state.deadlineAt)
          }
        } else writeScrollTop(top, false)
      }
      if (Math.abs(root.scrollTop - top) > 1) {
        if (useSmooth && smoothSnapTimer === null) { state.deadlineAt ??= performance.now() + SMOOTH_HARD_DEADLINE_MS; armSmoothSnap(epoch, state.deadlineAt) }
        return false
      }
      if (estimated || snappedFromSmooth) {
        if (writeFence?.smooth || Math.abs(root.scrollTop - top) > 0.5) writeScrollTop(top, false)
        else props.virtualizerBridge?.syncScrollOffset(root.scrollTop)
        if (snappedFromSmooth) state = { ...state, behavior: "auto" }
        jumpPassCount += 1
        if (jumpPassCount < MAX_JUMP_PASSES) { scheduleFrame(); return false }
      }
      if (writeFence?.smooth || Math.abs(root.scrollTop - top) > 0.5) writeScrollTop(top, false)
      clearSmoothSnapTimer()
      jumpPassCount = 0
      writeFence = null
      snapshotGeometry(root)
      const wasReadReady = readReady
      const settledState = state
      initialSettled = true
      entryResolved = true
      setOutcomeOnce("success")
      if (settledState.kind === "present" || settledState.kind === "initial") {
        state = { mode: "following", tailOffsetPx: 0 }
      } else if (settledState.kind === "new") {
        const anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
        state = { mode: "detached", reason: "new-boundary", anchor: anchor ?? (settledState.targetId ? { anchorId: settledState.targetId, anchorKey: null, viewportOffset: 0, firstMessageKey: firstMessageKeyOf(props.items) } : null) }
      } else if (distanceFromEnd(root) <= PHYSICAL_BOTTOM_TOLERANCE_PX && !props.hasMoreNewer) {
        state = { mode: "following", tailOffsetPx: 0 }
      } else {
        const anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
        state = { mode: "detached", reason: "target", anchor: anchor ?? (settledState.targetId ? { anchorId: settledState.targetId, anchorKey: null, viewportOffset: 0, firstMessageKey: firstMessageKeyOf(props.items) } : null) }
      }
      if (wasReadReady && !needsMove) setReadReady(true)
      else { pendingReadReady = true; scheduleFrame() }
      setResumeValidated(true)
      if (settledState.notifyTarget && settledState.targetId) {
        positionedTarget = settledState.targetId
        props.onScrollTargetPositioned?.(settledState.targetId)
      }
      if (settledState.kind === "new" && newOp?.id === settledState.targetId) finishNewOp("success")
      automaticReadingEpoch = null
      updateNewDividerVisibility(true)
      syncIndicators(true)
      return true
    }

    if (state.mode === "following") {
      if (props.hasMoreNewer && props.dataState === "ready" && initialSettled) { snapshotGeometry(root, geo); syncIndicators(false); return true }
      if ((trigger === "content-resize" || trigger === "layout-append") && isUpwardScrollAwayFromTail(root, prevGeo, geo)) {
        detach(true, "user")
        snapshotGeometry(root, geo)
        return true
      }
      const unshiftedUpward = trigger === "content-resize" && !!prevGeo && prevGeo.clientHeight === geo.clientHeight && prevGeo.clientWidth === geo.clientWidth && prevGeo.tailPaddingEnd === props.tailPaddingEnd && Math.abs(geo.scrollHeight - prevGeo.scrollHeight) <= 0.5 && geo.scrollTop < prevGeo.scrollTop - 0.5 && performance.now() - lastScrollInput < PREVIEW_SCROLL_IDLE_MS
      if (unshiftedUpward) {
        state.tailOffsetPx = Math.max(0, Math.min(maxScroll - geo.scrollTop, CONVERSATION_TAIL_SPACE_PX))
        snapshotGeometry(root, geo)
      } else if (trigger === "footer-resize" || trigger === "viewport-resize" || trigger === "keyboard-settle" || trigger === "content-resize") {
        writeScrollTop(Math.max(0, Math.min(maxScroll - state.tailOffsetPx, maxScroll)), false)
      } else { state.tailOffsetPx = 0; writeScrollTop(maxScroll, false) }
      recordSyncedLayout(root, prevFirstKey, prevTailKey); syncIndicators(false)
      return true
    }

    if (trigger === "keyboard-settle") {
      const deltaInsetPx = opts?.deltaInsetPx ?? 0
      const clampedGrowth = !!prevGeo && deltaInsetPx < 0 && root.clientHeight > prevGeo.clientHeight && prevGeo.scrollTop > maxScroll && Math.abs(root.scrollTop - maxScroll) <= 1
      writeScrollTop((clampedGrowth ? prevGeo.scrollTop : root.scrollTop) + deltaInsetPx, false)
      scrollBookkeepingNeedsAnchor = false
      state.anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
      syncIndicators(false)
      return true
    }

    const dragging = Boolean(activeTouch && (activeTouch.draggedUp || activeTouch.draggedDown)) || Array.from(activePointers.values()).some((pt) => pt.draggedUp || pt.draggedDown)
    if (dragging) {
      const currentFirstKey = firstMessageKeyOf(props.items)
      const prefixChanged = (!!state.anchor?.firstMessageKey && currentFirstKey !== null && state.anchor.firstMessageKey !== currentFirstKey)
        || trigger === "layout-prepend" || Boolean(opts?.prefixShifted)
      if (prevGeo && state.anchor) {
        const adj = computeDragAnchorAdjustment(root, props, state.anchor, prevGeo, currentFirstKey, prefixChanged)
        if (adj.kind === "compensate") {
          writeScrollTop(root.scrollTop + adj.delta, false)
          state.anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
        } else if (adj.kind === "update-first-key") state.anchor.firstMessageKey = adj.firstKey
      }
      if (prefixChanged) props.virtualizerBridge?.setTransientPinKeys([])
      syncIndicators(false)
      return true
    }

    const currentFirstKey = firstMessageKeyOf(props.items)
    const prepended = !!state.anchor?.firstMessageKey && currentFirstKey !== null && state.anchor.firstMessageKey !== currentFirstKey
    const pureVerticalResize = (trigger === "footer-resize" || trigger === "viewport-resize") && !!prevGeo
      && prevGeo.clientWidth === root.clientWidth
      && Math.abs((root.scrollHeight - props.tailPaddingEnd) - (prevGeo.scrollHeight - prevGeo.tailPaddingEnd)) <= 1
      && !prepended
    if (pureVerticalResize && prevGeo) {
      writeScrollTop(Math.min(prevGeo.scrollTop, maxScroll), false)
      scrollBookkeepingNeedsAnchor = false
      state.anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
      syncIndicators(false)
      return true
    }

    const unshiftedUserScroll = trigger === "content-resize" && !!prevGeo && prevGeo.clientHeight === geo.clientHeight && prevGeo.clientWidth === geo.clientWidth && Math.abs(geo.scrollHeight - prevGeo.scrollHeight) <= 0.5 && Math.abs(geo.scrollTop - prevGeo.scrollTop) > 0.5 && performance.now() - lastScrollInput < PREVIEW_SCROLL_IDLE_MS
    if ((scrollBookkeepingNeedsAnchor || unshiftedUserScroll) && !prepended && !opts?.prefixShifted && trigger !== "layout-prepend") {
      if (scrollBookkeepingRafId === null) scrollBookkeepingNeedsAnchor = false
      state.anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
      snapshotGeometry(root, geo); syncIndicators(false)
      return true
    }

    if (state.anchor) {
      const bounds = resolveAnchorBounds(root, props, state.anchor)
      if (bounds && bounds.height > 0) {
        const drift = (bounds.top - root.getBoundingClientRect().top) - state.anchor.viewportOffset
        if (Math.abs(drift) > 0.5) {
          const desired = root.scrollTop + drift
          writeScrollTop(desired, false)
          if (Math.abs(root.scrollTop - desired) > 0.5) state.anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
        } else snapshotGeometry(root)
      } else if (prepended && props.virtualizerBridge && state.anchor.firstMessageKey) {
        const previousFirstKey = state.anchor.firstMessageKey
        const movedFirstIdx = props.items.findIndex((item) => item.key === previousFirstKey)
        if (movedFirstIdx > 0) {
          const prefixDelta = props.virtualizerBridge.estimatePrefixHeight(props.items, movedFirstIdx)
          if (prefixDelta > 0.5) {
            writeScrollTop(root.scrollTop + prefixDelta, false)
            state.anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
          }
        }
      }
      if (previewAnchor && trigger === "content-resize") {
        if (state.anchor === previewAnchor) state.anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
        previewAnchor = null
      }
      if (prepended && state.anchor) state.anchor.firstMessageKey = currentFirstKey
    } else snapshotGeometry(root)
    if (prepended || trigger === "layout-prepend") {
      props.virtualizerBridge?.setTransientPinKeys([])
    }
    syncIndicators(false)
    return true
  }

  const tryReattach = (explicitDownward: boolean, fromRelease = false) => {
    const root = getRoot()
    if (!root || state.mode !== "detached" || !readReady || props.dataState !== "ready"
      || props.hasMoreNewer || props.isFetchingNewer || paginationByDirection.newer !== null) return
    if (activeTouch?.draggedUp || Array.from(activePointers.values()).some((pt) => pt.draggedUp)) return
    const dist = distanceFromEnd(root)
    if (state.reason === "new-boundary") {
      if (explicitDownward && dist <= PHYSICAL_BOTTOM_TOLERANCE_PX) { state = { mode: "following", tailOffsetPx: 0 }; syncIndicators(true) }
      return
    }
    if ((explicitDownward || fromRelease) && dist <= CONVERSATION_TAIL_SPACE_PX) {
      state = { mode: "following", tailOffsetPx: Math.max(0, Math.min(dist, CONVERSATION_TAIL_SPACE_PX)) }
      syncIndicators(true)
    }
  }

  const requestPresentPosition = (request?: MessageRequest | void, userInitiated = true) => {
    if (!props.visible || (request && !request.accepted)) return
    clearSmoothSnapTimer()
    jumpPassCount = 0
    finishNewOp("cancelled")
    epoch += 1
    const opEpoch = epoch
    if (userInitiated) presentOriginEpoch = opEpoch
    hiddenResumeFollowing = null
    initialSettled = true
    entryResolved = true
    pendingInitialResizeSync = false
    setReadReady(false)
    const op: PresentOp = { epoch: opEpoch, userInitiated, allowAttachedTail: false, fetchingSeen: false }
    if (request?.accepted) {
      const receipt: NonNullable<PresentOp["receipt"]> = { before: props.messageWindow }
      op.receipt = receipt
      const complete = (result: MessageRequestResult) => { if (presentOp === op && epoch === opEpoch) { receipt.result = result; bumpRequestRevision() } }
      void request.completed.then(complete, () => complete({ status: "error" }))
    }
    presentOp = op
    state = { mode: "jumping", kind: "present", targetId: null, align: "end", behavior: userInitiated ? messageScrollBehavior() : "auto", notifyTarget: false }
    syncIndicators(true)
  }

  let activePreScroll: (() => void) | null = null
  const scrollBridgeControl: ScrollBridgeControl = {
    writeFencedScrollTop(top, behavior) {
      const root = getRoot()
      if (!root || !props.visible || root.clientHeight <= 0) return
      const externalMove = !writeFence && !!lastGeometry && Math.abs(root.scrollTop - lastGeometry.scrollTop) > 1
      writeScrollTopToRoot(root, top, behavior === "smooth", false)
      if (externalMove && state.mode === "detached" && behavior !== "smooth") {
        scrollBookkeepingNeedsAnchor = true
      }
    },
    getMode: () => state.mode,
    getAnchorKey: () => (state.mode === "detached" ? state.anchor?.anchorKey ?? null : null),
    getAnchorId: () => (state.mode === "detached" ? state.anchor?.anchorId ?? null : null),
    getJumpTargetKey() {
      if (state.mode !== "jumping" || !state.targetId) return null
      const idx = state.kind === "new"
        ? findMountScrollTargetIndex(props.items, state.targetId)
        : findMessageIndex(props.items, state.targetId)
      return idx !== null ? props.items[idx]?.key ?? null : null
    },
    notifyTotalSizeChanged(options) {
      if (!entryResolved || !props.visible || state.mode !== "following") return
      if (props.hasMoreNewer && props.dataState === "ready" && initialSettled) return
      if (options?.defer) {
        scheduleFrame()
        return
      }
      const root = getRoot()
      if (!root) return
      const geo = readGeometry(root)
      if (geo.clientHeight <= 0 || geo.clientWidth <= 0) return
      if (isUpwardScrollAwayFromTail(root, lastGeometry, geo)) { detach(true, "user"); snapshotGeometry(root, geo); return }
      const target = Math.max(0, Math.max(0, geo.scrollHeight - geo.clientHeight) - state.tailOffsetPx)
      if (Math.abs(geo.scrollTop - target) > 0.5) writeScrollTopToRoot(root, target, false, true, geo)
      else snapshotGeometry(root, geo)
      recordSyncedLayout(root, prevFirstKey, prevTailKey)
    },
    shouldAdjustScrollPositionOnItemSizeChange(item, delta, scrollOffset) {
      const root = getRoot()
      if (!root) return false
      const change = takePreviewResize(root, item.index, delta)
      if (state.mode !== "detached" || !props.visible || Math.abs(delta) < 0.5 || (props.virtualizerBridge?.getViewportHeight?.() ?? lastGeometry?.clientHeight ?? root.clientHeight) <= 0) return false
      const cutoffOffset = (props.virtualizerBridge?.getListTopOffset() ?? 0) - (scrollBookkeepingNeedsAnchor ? 0 : Math.max(0, state.anchor?.viewportOffset ?? 0))
      const currentScrollTop = writeFence || scrollOffset == null || Math.abs(item.end - (scrollOffset - cutoffOffset)) <= 8 ? root.scrollTop : scrollOffset
      const currentFirstKey = firstMessageKeyOf(props.items)
      if (prevFirstKey !== null && currentFirstKey !== null && prevFirstKey !== currentFirstKey) return false
      const anchorCutoff = currentScrollTop - cutoffOffset
      if (item.end <= anchorCutoff + 0.5) return true
      if (!change || !state.anchor || manualOriginEpoch !== epoch || !readReady || !props.active || props.entryChanged) return false
      if (props.dataState !== "ready" || props.presentPending || props.isFetchingOlder || props.isFetchingNewer) return false
      if (activeTouch || activePointers.size || scrollBookkeepingNeedsAnchor || performance.now() - lastScrollInput < PREVIEW_SCROLL_IDLE_MS) return false
      if (!lastGeometry || Math.abs(currentScrollTop - lastGeometry.scrollTop) > 0.5) return false
      const anchor = capturePreviewReadingAnchor(root, props.items, props.viewportInsetEnd, state.anchor, change)
      if (!anchor) return false
      state.anchor = anchor
      previewAnchor = anchor
      return true
    },
    getPrependPinKey(visible, currentFirstKey) {
      if (!visible || state.mode !== "detached" || !state.anchor) return null
      if (prevFirstKey === null || currentFirstKey === null || prevFirstKey === currentFirstKey) return null
      return state.anchor.anchorKey ?? state.anchor.anchorId
    },
    isInitialTailPending() { return !entryResolved && pendingInitialResizeSync && !props.initialPositionMessageId && !props.scrollToMessageId },
    onBeforeVirtualizerScroll() { activePreScroll?.() },
  }

  return {
    setRoot(next: HTMLDivElement | null) {
      if (rootEl !== next) lastSyncedLayout = null
      rootEl = next
    },
    setProps(next: ResolvedProps) { props = next },
    scrollBridgeControl,
    syncIndicators,
    reconcileScroll,
    reportReadingMessage,
    updateNewDividerVisibility,
    requestPresentPosition,
    resetForEntry(firstKey: string | null, tailKey: string | undefined) {
      setOlderFillRetired(false); clearAllPagination(); clearSmoothSnapTimer(); cancelScrollBookkeeping()
      jumpPassCount = 0
      finishNewOp("cancelled"); presentOp = null; hiddenResumeFollowing = null; manualOriginEpoch = null
      presentOriginEpoch = null; targetIntent = null; positionedTarget = null; lastReportedReading = null; lastReportedReadingRange = null
      automaticReadingEpoch = null; writeFence = null; lastSyncedLayout = null; lastGeometry = null; previewAnchor = null; lastScrollInput = -Infinity; dividerVisibility = "pending"
      props.virtualizerBridge?.setTransientPinKeys([])
      consumedPresentVersion = props.presentVersion ?? 0
      consumedLocalSubmitVersion = props.localSubmitVersion ?? 0
      epoch += 1
      if (!(props.preserveInitialPresentation && positionOutcome !== "pending")) {
        positionOutcome = "pending"
        uiStore.setState((cur) => (cur.positionOutcome === "pending" ? cur : { ...cur, positionOutcome: "pending" }))
        initialSettled = false; entryResolved = false; pendingInitialResizeSync = false; pendingReadReady = false; setReadReady(false)
        state = { mode: "following", tailOffsetPx: 0 }
      } else { initialSettled = true; entryResolved = true; pendingInitialResizeSync = false }
      prevFirstKey = firstKey; prevTailKey = tailKey; prevLeadingState = leadingStateOf(props.items)
      syncIndicators(true)
    },
    syncVisibility(hasMessages: boolean) {
      const root = getRoot()
      if (!props.visible) {
        lastSyncedLayout = null
        pendingInitialResizeSync = false
        if (readReady && props.dataState !== "error" && props.dataState !== "empty" && state.mode === "following" && !props.hasMoreNewer && root) {
          hiddenResumeFollowing = { entry: props.positionEntry, root }
        } else if (props.dataState === "error" || props.dataState === "empty") hiddenResumeFollowing = null
        manualOriginEpoch = null; presentOriginEpoch = null; lastScrollInput = -Infinity; setResumeValidated(false); clearAllPagination()
        clearSmoothSnapTimer(); cancelScrollBookkeeping()
        if (rafId !== null) { window.cancelAnimationFrame(rafId); rafId = null }
        return
      }
      const hidden = hiddenResumeFollowing
      if (!hidden) { setResumeValidated(true); return }
      if (hidden.entry !== props.positionEntry || hidden.root !== root || props.entryChanged || props.dataState === "error" || props.dataState === "empty" || state.mode !== "following") {
        hiddenResumeFollowing = null; setResumeValidated(true)
      } else if (props.hasMoreNewer || props.presentPending) {
        setResumeValidated(false)
      } else if (props.dataState === "ready" && props.initialScrollReady && hasMessages && !props.isFetchingNewer && !props.isFetchingOlder && root && root.clientHeight > 0) {
        hiddenResumeFollowing = null; reconcileScroll("resume"); setResumeValidated(true); setReadReady(true); updateNewDividerVisibility(false)
      } else if (props.initialScrollReady && hasMessages && root && root.clientHeight > 0) {
        reconcileScroll("resume"); setResumeValidated(false)
      }
    },
    maybeResumePresentJump() {
      const hidden = hiddenResumeFollowing
      if (!props.visible || !hidden || hidden.entry !== props.positionEntry || hidden.root !== getRoot()
        || state.mode === "jumping" || !props.onJumpToPresent || !props.initialScrollReady
        || (!props.hasMoreNewer && !props.presentPending) || (props.dataState !== "ready" && !props.presentPending)) return
      const req = props.presentPending ? props.presentRequest : (!props.isFetchingNewer && !props.isFetchingOlder ? props.onJumpToPresent() : undefined)
      if (req?.accepted) requestPresentPosition(req, false)
    },
    syncScrollTarget() {
      const target = props.scrollToMessageId ?? null
      if (newOp && newOp.priorTarget === target) return
      if (!props.visible && target) return
      const changed = targetIntent !== target
      if (!changed && (!target || positionedTarget === target || (state.mode === "jumping" && state.targetId === target && state.notifyTarget))) return
      targetIntent = target
      if (!target) {
        if (state.mode === "jumping" && state.kind === "message") detach(false, "target", "cancelled")
        positionedTarget = null
        return
      }
      if (changed) positionedTarget = null
      if (props.targetDataState === "pending") {
        if (changed && (entryResolved || state.mode !== "following")) {
          epoch += 1; jumpPassCount = 0; setReadReady(false)
          state = { mode: "jumping", kind: "message", targetId: target, align: "center", behavior: "auto", notifyTarget: true }
          if (props.initialScrollReady) setOutcomeOnce("cancelled")
          syncIndicators(true)
        }
        return
      }
      if (props.targetDataState === "error" && props.initialScrollReady && positionOutcome === "pending") {
        positionedTarget = target; props.onScrollTargetCancelled?.(target); return
      }
      epoch += 1; jumpPassCount = 0; initialSettled = true; entryResolved = true; setReadReady(false)
      state = { mode: "jumping", kind: "message", targetId: target, align: "center", behavior: "auto", notifyTarget: true }
      syncIndicators(true); scheduleFrame()
    },
    syncLocalSubmit(hasMessages: boolean) {
      const version = props.localSubmitVersion ?? 0
      if (version === consumedLocalSubmitVersion) return
      const accepted = version > consumedLocalSubmitVersion
      consumedLocalSubmitVersion = version
      if (!accepted || !props.visible) return
      if ((props.hasMoreNewer || props.isFetchingNewer) && props.presentRequest !== undefined) {
        if (props.presentRequest) requestPresentPosition(props.presentRequest, false)
        else detach(false, "user", "cancelled")
        return
      }
      const alreadyFollowing = state.mode === "following" && initialSettled && readReady && hasMessages && !props.hasMoreNewer && !props.isFetchingNewer
      epoch += 1; jumpPassCount = 0; initialSettled = true; entryResolved = true; presentOriginEpoch = null
      if (alreadyFollowing) { state = { mode: "following", tailOffsetPx: 0 }; reconcileScroll("layout-append"); return }
      if (!hasMessages || props.hasMoreNewer || props.isFetchingNewer) {
        presentOp = { epoch, userInitiated: false, allowAttachedTail: !props.hasMoreNewer && !props.isFetchingNewer, fetchingSeen: !!props.isFetchingNewer }
      }
      state = { mode: "jumping", kind: "present", targetId: null, align: "end", behavior: messageScrollBehavior(), notifyTarget: false }
      syncIndicators(true)
    },
    syncAsyncOps(hasMessages: boolean) {
      // Present op
      const completedWindow = hasMessages && !props.hasMoreNewer && !props.isFetchingNewer && !!props.presentVersion && consumedPresentVersion !== props.presentVersion
      if (completedWindow) consumedPresentVersion = props.presentVersion!
      if (presentOp && presentOp.epoch === epoch) {
        if (presentOp.receipt) {
          const res = presentOp.receipt.result
          if (res) {
            if (res.status !== "success" || props.dataState === "error") { presentOp = null; detach(false, "user", "error") }
            else {
              const ws = res.windowState?.(props.messageWindow) ?? (props.messageWindow === res.window ? "ready" : props.messageWindow === presentOp.receipt.before ? "pending" : "retired")
              if (ws === "retired") { presentOp = null; detach(false, "user", "cancelled") }
              else if (ws !== "pending" && props.dataState !== "pending") {
                presentOp = null
                if (props.dataState === "empty") { detach(false, "user", "empty"); setReadReady(true) }
                else reconcileScroll("jump", { allowNotify: true })
              }
            }
          }
        } else if (props.dataState !== "pending") {
          if (props.isFetchingNewer) presentOp.fetchingSeen = true
          else if (presentOp.fetchingSeen && props.hasMoreNewer) { presentOp = null; detach(false, "user", "cancelled") }
          else if (hasMessages && !props.hasMoreNewer && (completedWindow || presentOp.allowAttachedTail)) { presentOp = null; reconcileScroll("jump", { allowNotify: true }) }
        }
      }
      // New-boundary op
      if (newOp && newOp.loaded && props.targetDataState === "ready") {
        if (newOp.id !== props.newDividerBefore) { finishNewOp("missing"); detach(false, "user", "cancelled") }
        else if (findMessageIndex(props.items, newOp.id) !== null) {
          clearAllPagination()
          if (state.mode !== "jumping" || state.targetId !== newOp.id) { jumpPassCount = 0; state = { mode: "jumping", kind: "new", targetId: newOp.id, align: "start", behavior: messageScrollBehavior(), notifyTarget: false } }
          reconcileScroll("jump", { allowNotify: true })
        } else if (props.messageWindow === newOp.window) { finishNewOp("missing"); detach(false, "user", "cancelled") }
      }
      // Pagination ops (decoupled per direction)
      for (const dir of ["older", "newer"] as const) {
        const page = paginationByDirection[dir]
        if (!page) continue
        const finishPage = () => {
          if (paginationByDirection[dir] === page) paginationByDirection[dir] = null
          setPaginationPending(dir, false)
        }
        if (props.dataState === "empty" || props.dataState === "error") { finishPage(); continue }
        const waiting = props.dataState === "pending" && !(page.fillingViewport && props.initialScrollReady)
        if (page.receipt) {
          const res = page.receipt.result
          if (!res) continue
          if (page.fillingViewport && res.status === "retired") {
            setOlderFillRetired(true, page.receipt.before)
          }
          const ws = res.status === "success" ? res.windowState?.(props.messageWindow) : undefined
          if (res.status !== "success" || res.window === page.receipt.before || ws === "retired") { finishPage(); continue }
          const rowsChanged = props.messageRows !== page.beforeRows
          const applyPinTail = () => {
            if (page.pinTail && (state.mode === "following" || hiddenResumeFollowing !== null)) {
              state = { mode: "following", tailOffsetPx: 0 }
              reconcileScroll("layout-prepend")
            }
          }
          if (props.messageWindow !== res.window && props.messageWindow !== page.receipt.before) { if (rowsChanged) applyPinTail(); finishPage(); continue }
          if (props.messageWindow !== res.window || waiting || !rowsChanged) continue
          applyPinTail(); finishPage()
        } else {
          const fetching = page.direction === "older" ? props.isFetchingOlder : props.isFetchingNewer
          if (fetching) page.fetchingSeen = true
          else if (page.fetchingSeen) finishPage()
        }
      }
    },
    syncLayout(hasMessages: boolean, firstKey: string | null, tailKey: string | undefined) {
      if (!props.visible) { lastSyncedLayout = null; return } // Never advance prev keys or mutate scroll state while hidden
      const root = getRoot()
      const hadPrevFirst = prevFirstKey
      const hadPrevTail = prevTailKey
      const hadPrevLeadingState = prevLeadingState
      const leadingState = leadingStateOf(props.items)
      prevFirstKey = firstKey
      prevTailKey = tailKey
      prevLeadingState = leadingState
      const eff = state.mode === "jumping" && (state.kind === "message" || state.kind === "new") ? props.targetDataState : props.dataState
      if (eff === "error" || eff === "empty") {
        lastSyncedLayout = null
        pendingInitialResizeSync = false
        if (eff === "error") { pendingReadReady = false; setReadReady(false) }
        if (!initialSettled || state.mode === "jumping") {
          setOutcomeOnce(eff); initialSettled = true; entryResolved = true
          if (eff === "empty") setReadReady(true)
          if (state.mode === "jumping") detach(false, "user", eff)
        }
        return
      }
      if (
        root
        && props.virtualizerBridge
        && entryResolved
        && (state.mode === "following" || (state.mode === "detached" && !scrollBookkeepingNeedsAnchor && !presentOp && !props.scrollToMessageId && !previewAnchor))
        && lastGeometry !== null
        && lastSyncedLayout !== null
      ) {
        const currentTotalSize = props.virtualizerBridge.getTotalSize()
        if (
          currentTotalSize >= 0
          && lastSyncedLayout.mode === state.mode
          && lastSyncedLayout.root === root
          && lastSyncedLayout.itemsLength === props.items.length
          && lastSyncedLayout.firstKey === firstKey
          && lastSyncedLayout.tailKey === tailKey
          && lastSyncedLayout.totalSize === currentTotalSize
          && lastSyncedLayout.tailPaddingEnd === props.tailPaddingEnd
          && lastSyncedLayout.viewportInsetEnd === props.viewportInsetEnd
          && lastSyncedLayout.dataState === props.dataState
          && lastSyncedLayout.hasMoreNewer === props.hasMoreNewer
          && lastSyncedLayout.newDividerBefore === props.newDividerBefore
        ) {
          if (props.preserveInitialPresentation && !readReady && props.dataState === "ready" && props.targetDataState === "ready") setReadReady(true)
          return
        }
        if (state.mode === "detached") {
          const fastLeadingChanged = firstKey !== null && firstKey === hadPrevFirst
            && hadPrevLeadingState !== null && leadingState !== null && leadingState !== hadPrevLeadingState
          const fastGeo = tryDetachedPureTailAppendGeometry({
            root, items: props.items, anchor: state.anchor, bridge: props.virtualizerBridge,
            lastGeometry, lastSyncedLayout, firstKey, tailKey, hadPrevFirst, hadPrevTail,
            leadingChanged: fastLeadingChanged, tailPaddingEnd: props.tailPaddingEnd,
            viewportInsetEnd: props.viewportInsetEnd, hasMoreNewer: props.hasMoreNewer,
            scrollBookkeepingNeedsAnchor, hasPendingJump: Boolean(presentOp || props.scrollToMessageId),
            hasPreviewAnchor: Boolean(previewAnchor),
          })
          if (fastGeo) {
            lastGeometry = fastGeo
            recordSyncedLayout(root, firstKey, tailKey)
            syncIndicators(false, undefined, fastGeo)
            if (props.preserveInitialPresentation && !readReady && props.dataState === "ready" && props.targetDataState === "ready") setReadReady(true)
            updateNewDividerVisibility(false)
            return
          }
        }
      }
      if (
        !entryResolved
        && root
        && !props.initialPositionMessageId
        && !props.scrollToMessageId
        && props.virtualizerBridge?.hasWarmObservedRect?.()
      ) {
        if ((!props.initialScrollReady && props.dataState === "pending") || !hasMessages) return
        pendingInitialResizeSync = true
        scheduleFrame()
        return
      }
      if (!root || root.clientHeight <= 0 || root.clientWidth <= 0) { lastSyncedLayout = null; if (hasMessages && (props.initialScrollReady || props.dataState === "ready")) scheduleFrame(); return }
      if (!entryResolved) {
        if ((!props.initialScrollReady && props.dataState === "pending") || !hasMessages) return
        if (props.initialPositionMessageId) {
          pendingInitialResizeSync = false
          entryResolved = true
          jumpPassCount = 0
          state = { mode: "jumping", kind: "message", targetId: props.initialPositionMessageId, align: "center", behavior: "auto", notifyTarget: false }
          reconcileScroll("jump", { allowNotify: true })
          if (pendingReadReady) scheduleFrame()
          return
        }
        resolveInitialTailEntry(root, firstKey, tailKey)
        return
      }
      if (state.mode === "jumping") {
        lastSyncedLayout = null
        if (!presentOp) { const settled = reconcileScroll("jump", { allowNotify: false }); if (!settled || pendingReadReady) scheduleFrame() }
        return
      }
      const prepended = firstKey !== null && hadPrevFirst !== null && firstKey !== hadPrevFirst
      const leadingChanged = !prepended && firstKey !== null && firstKey === hadPrevFirst
        && hadPrevLeadingState !== null && leadingState !== null && leadingState !== hadPrevLeadingState
      const appended = tailKey !== undefined && hadPrevTail !== undefined && tailKey !== hadPrevTail
      const vpChanged = !!lastGeometry && (lastGeometry.clientHeight !== root.clientHeight || lastGeometry.clientWidth !== root.clientWidth || lastGeometry.tailPaddingEnd !== props.tailPaddingEnd)
      const trigger: ReconcileTrigger = prepended ? "layout-prepend" : appended ? "layout-append" : (state.mode === "following" && vpChanged) ? "viewport-resize" : "content-resize"
      reconcileScroll(trigger, leadingChanged ? { prefixShifted: true } : undefined)
      if (
        olderFillRetired
        && props.messageWindow !== olderFillRetiredWindow
        && root.clientHeight > 0
        && root.scrollHeight <= root.clientHeight + 1
      ) {
        setOlderFillRetired(false)
      }
      recordSyncedLayout(root, firstKey, tailKey)
      if (props.preserveInitialPresentation && !readReady && props.dataState === "ready" && props.targetDataState === "ready") setReadReady(true)
      updateNewDividerVisibility(false)
    },
    attachDom(root: HTMLDivElement) {
      const getState = (): ScrollState => state
      let readingAnchorRetryCount = 0
      const flushScrollBookkeeping = () => {
        if (scrollBookkeepingRafId !== null) {
          window.cancelAnimationFrame(scrollBookkeepingRafId)
          scrollBookkeepingRafId = null
        }
        const needsAnchor = scrollBookkeepingNeedsAnchor
        const shouldReportReading = scrollBookkeepingReportReading
        scrollBookkeepingNeedsAnchor = false
        scrollBookkeepingReportReading = false
        if (!props.visible || !root.isConnected || (lastGeometry ? lastGeometry.clientHeight <= 0 : root.clientHeight <= 0)) return
        let anchor: ReadingAnchor | null | undefined
        if (needsAnchor && state.mode === "detached") {
          anchor = captureAutomaticBridgeAnchor(props.items, props.viewportInsetEnd, props.virtualizerBridge, lastGeometry)
            ?? captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
          state.anchor = anchor
        }
        if (state.mode === "detached") recordSyncedLayout(root, prevFirstKey, prevTailKey)
        syncIndicators(false, undefined, lastGeometry)
        updateNewDividerVisibility(true)
        if (shouldReportReading) {
          const resolvedAnchor = anchor
            ?? captureAutomaticBridgeAnchor(props.items, props.viewportInsetEnd, props.virtualizerBridge, lastGeometry)
            ?? captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
          if (resolvedAnchor && props.virtualizerBridge && !queryMessageBodyById(root, resolvedAnchor.anchorId)) {
            if (readingAnchorRetryCount < 2) {
              readingAnchorRetryCount += 1
              scheduleScrollBookkeeping(true, true)
            } else {
              readingAnchorRetryCount = 0
              reportReadingMessage(false, resolvedAnchor)
            }
          } else {
            readingAnchorRetryCount = 0
            reportReadingMessage(false, resolvedAnchor)
          }
        }
      }
      const scheduleScrollBookkeeping = (needsAnchor: boolean, shouldReportReading: boolean) => {
        scrollBookkeepingNeedsAnchor ||= needsAnchor
        scrollBookkeepingReportReading ||= shouldReportReading
        if (scrollBookkeepingRafId !== null) return
        scrollBookkeepingRafId = window.requestAnimationFrame(() => {
          scrollBookkeepingRafId = null
          flushScrollBookkeeping()
        })
      }
      let scrollHandledInPrePass = false
      const onScroll = () => {
        if (scrollHandledInPrePass) { scrollHandledInPrePass = false; return }
        readingAnchorRetryCount = 0
        if (!props.visible) return
        const geo = readGeometry(root)
        if (geo.clientHeight <= 0) return
        const prevGeo = lastGeometry
        if (prevGeo && (prevGeo.clientHeight !== geo.clientHeight || prevGeo.clientWidth !== geo.clientWidth || prevGeo.tailPaddingEnd !== props.tailPaddingEnd)) {
          if (state.mode !== "jumping" || !presentOp) { reconcileScroll("viewport-resize", { knownGeo: geo }); updateNewDividerVisibility(true); return }
        }
        const prevTop = prevGeo?.scrollTop ?? geo.scrollTop
        const delta = geo.scrollTop - prevTop
        const dist = Math.max(0, geo.scrollHeight - geo.clientHeight - geo.scrollTop)
        const fence = writeFence
        let isOwn = false
        if (fence) {
          if (!fence.smooth) {
            isOwn = Math.abs(geo.scrollTop - fence.top) <= PROGRAMMATIC_FENCE_TOLERANCE_PX
            if (!isOwn) writeFence = null
          } else {
            const landed = Math.abs(geo.scrollTop - fence.top) <= 1
            const inFlight = !landed && ((fence.top >= prevTop && delta >= -0.5 && geo.scrollTop <= fence.top + 1) || (fence.top <= prevTop && delta <= 0.5 && geo.scrollTop >= fence.top - 1))
            if (landed) { isOwn = true; writeFence = null; if (state.mode === "jumping") reconcileScroll("jump", { allowNotify: true, knownGeo: geo }) }
            else if (inFlight) { isOwn = true; if (state.mode === "jumping" && state.deadlineAt) armSmoothSnap(epoch, state.deadlineAt) }
            else { writeFence = null; clearSmoothSnapTimer() }
          }
        }
        if (isOwn) { snapshotGeometry(root, geo); scheduleScrollBookkeeping(false, false); return }
        if (state.mode === "following" && hiddenResumeFollowing !== null) {
          if (props.initialScrollReady && props.items.some((item) => item.kind === "message") && !props.hasMoreNewer && !props.presentPending) reconcileScroll("resume", { knownGeo: geo })
          scheduleScrollBookkeeping(false, false); return
        }
        if (Math.abs(delta) > 0.5) lastScrollInput = performance.now()
        const shChanged = !!prevGeo && prevGeo.scrollHeight !== geo.scrollHeight
        if (shChanged && state.mode === "following" && !isUpwardScrollAwayFromTail(root, prevGeo, geo) && !(props.hasMoreNewer && props.dataState === "ready" && initialSettled)) {
          reconcileScroll("content-resize", { knownGeo: geo }); scheduleScrollBookkeeping(false, false); return
        }
        if (Math.abs(delta) > 0.5) {
          const upwardAwayFromBottom = delta < 0 && dist > PHYSICAL_BOTTOM_TOLERANCE_PX
          if (activeTouch) {
            if (upwardAwayFromBottom) activeTouch.draggedUp = true
            else if (delta > 0) activeTouch.draggedDown = true
          }
          for (const pt of activePointers.values()) {
            if (upwardAwayFromBottom) pt.draggedUp = true
            else if (delta > 0) pt.draggedDown = true
          }
        }
        const moved = Math.abs(delta) > 0.5
        const userDetached = state.mode === "detached" && manualOriginEpoch === epoch
        let needsAnchor = false
        if (state.mode === "following") {
          if (geo.scrollHeight > geo.clientHeight + 1 && dist > CONVERSATION_TAIL_SPACE_PX && geo.scrollTop < prevTop) detach(true, "user")
          else if (dist <= CONVERSATION_TAIL_SPACE_PX) state.tailOffsetPx = Math.max(0, Math.min(dist, CONVERSATION_TAIL_SPACE_PX))
        } else if (state.mode === "detached") {
          if (delta > 0) tryReattach(true, false)
          const cur = getState()
          if (cur.mode === "detached") {
            if (moved && props.virtualizerBridge) {
              const bridgeAnchor = captureBridgeAnchor(root, props.items, props.virtualizerBridge)
              if (bridgeAnchor) cur.anchor = bridgeAnchor
              else if (cur.anchor && delta !== 0) {
                cur.anchor = { ...cur.anchor, viewportOffset: cur.anchor.viewportOffset - delta }
              }
            } else if (cur.anchor && delta !== 0) {
              cur.anchor = { ...cur.anchor, viewportOffset: cur.anchor.viewportOffset - delta }
            }
            if (moved) needsAnchor = true
          }
        } else if (moved && !shChanged && (!!fence || initialSettled)) {
          detach(true, "user")
          if (delta > 0) tryReattach(true, false)
          if (getState().mode === "detached") needsAnchor = true
        } else {
          reconcileScroll("jump", { allowNotify: true, knownGeo: geo })
        }
        snapshotGeometry(root, geo); scheduleScrollBookkeeping(needsAnchor, moved || userDetached)
      }

      const onScrollEnd = () => {
        if (scrollBookkeepingRafId !== null) flushScrollBookkeeping()
        if (props.visible && root.clientHeight > 0 && state.mode === "jumping" && state.behavior === "smooth") {
          reconcileScroll("jump", { allowNotify: true, forceSnap: true })
        }
      }
      const canUpwardTakeover = () => root.scrollHeight > root.clientHeight + 1 || props.hasMoreNewer || state.mode === "jumping"
      const onUpward = (captureWhenDetached = true) => {
        if (!props.visible || root.clientHeight <= 0 || !canUpwardTakeover()) return
        lastScrollInput = performance.now()
        if (state.mode !== "detached") detach(true, "user")
        else {
          manualOriginEpoch = epoch
          presentOriginEpoch = null
          if (captureWhenDetached) state.anchor = captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
        }
      }
      const onDownward = () => {
        if (!props.visible || root.clientHeight <= 0 || state.mode === "following") return
        lastScrollInput = performance.now()
        if (state.mode === "jumping") { if (state.kind === "present") return; detach(true, "user") }
        manualOriginEpoch = epoch; presentOriginEpoch = null; tryReattach(true, false)
      }
      const onWheel = (ev: WheelEvent) => {
        if (!props.visible || root.clientHeight <= 0 || ev.deltaY === 0) return
        if (ev.deltaY > 0) { onDownward(); return }
        if (ev.deltaY <= -WHEEL_UPWARD_THRESHOLD_PX && canUpwardTakeover() && !canScrollableDescendantScrollUp(ev.target, root)) onUpward(false)
      }
      const onKeyDown = (ev: KeyboardEvent) => {
        if (!props.visible || root.clientHeight <= 0 || isInteractiveKeyboardTarget(ev.target)) return
        if (ev.key === "ArrowUp" || ev.key === "PageUp" || ev.key === "Home" || (ev.key === " " && ev.shiftKey)) onUpward()
        else if (ev.key === "ArrowDown" || ev.key === "PageDown" || ev.key === "End" || (ev.key === " " && !ev.shiftKey)) onDownward()
      }
      const applyDragMove = (drag: ActiveDrag | undefined | null, y: number) => {
        if (!drag || drag.interactive || drag.draggedUp || drag.draggedDown) return
        const dy = y - drag.startY
        if (Math.abs(dy) < TOUCH_DRAG_THRESHOLD_PX) return
        if (dy > 0) { drag.draggedUp = true; onUpward() } else { drag.draggedDown = true; onDownward() }
      }
      const onTouchStart = (ev: TouchEvent) => { activeTouch = { startY: ev.touches[0]?.clientY ?? 0, interactive: isInteractiveScrollTarget(ev.target), draggedUp: false, draggedDown: false } }
      const onTouchMove = (ev: TouchEvent) => { if (ev.touches[0]) applyDragMove(activeTouch, ev.touches[0].clientY) }
      const onTouchEnd = (ev: TouchEvent) => { const prev = activeTouch; if (ev.touches.length > 0) return; activeTouch = null; if (prev && (prev.draggedUp || prev.draggedDown)) tryReattach(prev.draggedDown, true) }
      const onPointerDown = (ev: PointerEvent) => { if (ev.pointerType === "touch" || ev.pointerType === "pen") activePointers.set(ev.pointerId, { startY: ev.clientY, interactive: isInteractiveScrollTarget(ev.target), draggedUp: false, draggedDown: false }) }
      const onPointerMove = (ev: PointerEvent) => applyDragMove(activePointers.get(ev.pointerId), ev.clientY)
      const onPointerUp = (ev: PointerEvent) => { const entry = activePointers.get(ev.pointerId); if (!entry) return; activePointers.delete(ev.pointerId); if ((entry.draggedUp || entry.draggedDown) && activePointers.size === 0) tryReattach(entry.draggedDown, true) }
      const onBlur = () => { activeTouch = null; activePointers.clear() }

      activePreScroll = () => {
        if (!alive || !root.isConnected || state.mode !== "detached") return
        scrollHandledInPrePass = false; onScroll(); scrollHandledInPrePass = true
        queueMicrotask(() => { scrollHandledInPrePass = false })
      }
      const ac = new AbortController()
      const opts = { signal: ac.signal }
      const passive = { passive: true, signal: ac.signal }
      root.addEventListener("scroll", onScroll, passive)
      root.addEventListener("scrollend", onScrollEnd, passive)
      root.addEventListener("wheel", onWheel, passive)
      root.addEventListener("keydown", onKeyDown, opts)
      root.addEventListener("touchstart", onTouchStart, passive)
      root.addEventListener("touchmove", onTouchMove, passive)
      root.addEventListener("touchend", onTouchEnd, passive)
      root.addEventListener("touchcancel", onTouchEnd, passive)
      root.addEventListener("pointerdown", onPointerDown, opts)
      root.ownerDocument.addEventListener("pointermove", onPointerMove, passive)
      root.ownerDocument.addEventListener("pointerup", onPointerUp, opts)
      root.ownerDocument.addEventListener("pointercancel", onPointerUp, opts)
      root.ownerDocument.defaultView?.addEventListener("blur", onBlur, opts)

      const footer = root.closest<HTMLElement>(CONVERSATION_SURFACE_SELECTOR)?.querySelector<HTMLElement>(CONVERSATION_FOOTER_SELECTOR)
      let footerQueued = false
      let alive = true
      const observedFooter = new WeakSet<Element>()
      const syncFooter = () => {
        if (!alive || !entryResolved || !lastGeometry || !root.isConnected || !props.visible) return
        const geo = readGeometry(root)
        if (geo.clientHeight <= 0) return
        if (!lastGeometry || lastGeometry.clientHeight !== geo.clientHeight || lastGeometry.clientWidth !== geo.clientWidth || lastGeometry.tailPaddingEnd !== props.tailPaddingEnd) {
          reconcileScroll("footer-resize", { knownGeo: geo }); updateNewDividerVisibility(false)
          if (state.mode === "jumping") syncIndicators(true)
          else syncIndicators(false)
        }
      }
      const queueFooter = () => { if (footerQueued) return; footerQueued = true; queueMicrotask(() => { footerQueued = false; syncFooter() }) }
      const footerMo = footer && typeof MutationObserver !== "undefined" ? new MutationObserver((records) => { if (!attachFooter() && (records.some((r) => r.type === "attributes") || footer.contains(root.ownerDocument.activeElement))) queueFooter() }) : null
      const attachFooter = () => {
        if (!footer || !footerMo) return false
        const obs = (node: Element | null | undefined, opt: MutationObserverInit) => { if (!node || observedFooter.has(node)) return false; observedFooter.add(node); footerMo.observe(node, opt); return true }
        obs(footer, { attributes: true, attributeFilter: [FOOTER_SELECTION_ACTIVE_ATTR], childList: true, subtree: false })
        for (const child of footer.children) {
          const slot = child.getAttribute("data-slot")
          if (slot !== COMPOSER_ACCESSORY_SLOT && slot !== SELECTION_FOOTER_SLOT) obs(child, { childList: true, subtree: false })
        }
        obs(footer.querySelector<HTMLElement>(COMPOSER_BASE_SELECTOR)?.parentElement, { childList: true, subtree: false })
        return obs(footer.querySelector<HTMLElement>('[contenteditable="true"]'), { childList: true, subtree: false })
      }
      const onFooterInput = () => { attachFooter(); queueFooter() }

      const ro = new ResizeObserver((entries) => {
        if (!props.visible || root.clientHeight <= 0) return
        attachFooter()
        if (pendingInitialResizeSync && !entryResolved && !props.initialPositionMessageId && !props.scrollToMessageId) {
          const rootEntry = entries.find((entry) => entry.target === root)
          const box = rootEntry?.contentRect
          const observedWidth = box && box.width > 0 ? box.width : root.clientWidth
          const observedHeight = box && box.height > 0 ? box.height : root.clientHeight
          if (observedWidth > 0 && observedHeight > 0) {
            props.virtualizerBridge?.syncObservedRect?.(observedWidth, observedHeight)
          }
          const hasMsgs = props.items.some((item) => item.kind === "message")
          if ((props.initialScrollReady || props.dataState !== "pending") && hasMsgs) {
            resolveInitialTailEntry(root, prevFirstKey, prevTailKey)
            return
          }
        }
        const isVp = !!lastGeometry && (lastGeometry.clientHeight !== root.clientHeight || lastGeometry.clientWidth !== root.clientWidth || lastGeometry.tailPaddingEnd !== props.tailPaddingEnd)
        const isFooter = !!footer && entries.some((entry) => entry.target === footer)
        reconcileScroll(isFooter ? "footer-resize" : isVp ? "viewport-resize" : "content-resize")
        if (
          olderFillRetired
          && props.messageWindow !== olderFillRetiredWindow
          && root.clientHeight > 0
          && root.scrollHeight <= root.clientHeight + 1
        ) {
          setOlderFillRetired(false)
        }
        updateNewDividerVisibility(false)
        if (!entryResolved || state.mode === "jumping") syncIndicators(true)
        else syncIndicators(false)
      })
      ro.observe(root)
      const syncObserved = (prev: HTMLElement | null, sel: string) => {
        const next = root.querySelector<HTMLElement>(sel)
        if (next !== prev) { if (prev) ro.unobserve(prev); if (next) ro.observe(next) }
        return next
      }
      let rowsEl = syncObserved(null, MESSAGE_ROWS_SELECTOR), trailingEl = syncObserved(null, MESSAGE_TRAILING_CONTENT_SELECTOR)
      let contentEl = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
      const mo = new MutationObserver(() => {
        if (!props.visible) return
        const nextContent = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
        if (nextContent && nextContent !== contentEl) { contentEl = nextContent; mo.observe(nextContent, { childList: true }) }
        rowsEl = syncObserved(rowsEl, MESSAGE_ROWS_SELECTOR); trailingEl = syncObserved(trailingEl, MESSAGE_TRAILING_CONTENT_SELECTOR)
      })
      mo.observe(root, { childList: true })
      if (contentEl) mo.observe(contentEl, { childList: true })
      if (footer) { ro.observe(footer); attachFooter(); footer.addEventListener("input", onFooterInput, opts); footer.addEventListener("focusin", attachFooter, opts) }
      if (pendingReadReady) scheduleFrame()

      return () => {
        alive = false; activePreScroll = null; scrollHandledInPrePass = false
        ac.abort()
        ro.disconnect(); mo.disconnect(); footerMo?.disconnect()
        activeTouch = null; activePointers.clear(); clearSmoothSnapTimer(); cancelScrollBookkeeping()
        if (rafId !== null) { window.cancelAnimationFrame(rafId); rafId = null }
        if (fenceClearRaf !== null) { window.cancelAnimationFrame(fenceClearRaf); fenceClearRaf = null }
      }
    },
    onKeyboardSettle(deltaInsetPx: number) {
      const root = getRoot()
      if (!root || !props.visible || root.clientHeight <= 0 || Math.abs(deltaInsetPx) <= 0.01 || state.mode === "jumping") return
      reconcileScroll("keyboard-settle", { deltaInsetPx })
    },
    scrollToBottom() {
      if (!props.visible) return
      clearSmoothSnapTimer(); jumpPassCount = 0; finishNewOp("cancelled")
      epoch += 1; presentOriginEpoch = epoch; initialSettled = true; entryResolved = true; pendingInitialResizeSync = false
      state = { mode: "jumping", kind: "present", targetId: null, align: "end", behavior: messageScrollBehavior(), notifyTarget: false }
      reconcileScroll("jump", { allowNotify: true }); syncIndicators(true)
    },
    jumpTo(messageId: string, behavior: ScrollBehavior = messageScrollBehavior()) {
      if (!props.visible || findMessageIndex(props.items, messageId) === null) return
      clearSmoothSnapTimer(); jumpPassCount = 0; finishNewOp("cancelled")
      epoch += 1; presentOriginEpoch = null; initialSettled = true; entryResolved = true; pendingInitialResizeSync = false
      state = { mode: "jumping", kind: "message", targetId: messageId, align: "center", behavior: messageScrollBehavior(behavior), notifyTarget: false }
      reconcileScroll("jump", { allowNotify: true }); syncIndicators(true)
    },
    requestNewPosition(id: string, load?: () => MessageRequest): NewPositionRequest {
      if (!props.visible || props.newDividerBefore !== id || newOp || (!load && findMessageIndex(props.items, id) === null)) return { accepted: false }
      const prevState = state
      if (prevState.mode === "following") state = { mode: "detached", reason: "new-boundary", anchor: captureVisibleAnchor(getRoot(), props.items, props.viewportInsetEnd, props.virtualizerBridge) }
      epoch += 1; const opEpoch = epoch; initialSettled = true; entryResolved = true; pendingInitialResizeSync = false
      const timeout = new AbortController()
      let finish!: (result: NewPositionResult) => void
      const completed = new Promise<NewPositionResult>((resolve) => { finish = (result) => { resolve(result); timeout.abort() } })
      const op: NewOp = { epoch: opEpoch, id, priorTarget: targetIntent, loaded: !load, prevState, finish }
      newOp = op
      void withConversationReadDeadline(timeout.signal, () => completed).catch(() => { if (newOp === op) detach(false, "user", "error") })
      try {
        const request = load?.()
        if (request && !request.accepted) { finishNewOp("cancelled"); return { accepted: false } }
        if (request?.accepted) {
          op.cancel = request.cancel
          const complete = (result: MessageRequestResult) => {
            if (newOp !== op || epoch !== opEpoch) return
            if (result.status === "success") { op.loaded = true; op.window = result.window; bumpRequestRevision() }
            else { finishNewOp(result.status); detach(false, "user", result.status === "error" ? "error" : "cancelled") }
          }
          void request.completed.then(complete, () => complete({ status: "error" }))
        } else bumpRequestRevision()
      } catch { detach(false, "user", "error") }
      return { accepted: true, completed }
    },
    capturePageAnchor(direction: "older" | "newer", fillingViewport?: boolean) {
      if (paginationByDirection[direction] || state.mode === "jumping") return false as const
      if (direction === "older" && !fillingViewport && olderFillRetired) {
        const root = getRoot()
        if (
          props.messageWindow !== olderFillRetiredWindow
          && root
          && root.clientHeight > 0
          && root.scrollHeight <= root.clientHeight + 1
        ) {
          setOlderFillRetired(false)
        } else {
          return false as const
        }
      }
      const resumingTail = direction === "newer" && hiddenResumeFollowing !== null
      const pinTail = (direction === "older" && state.mode === "following") || (!!fillingViewport && !props.hasMoreNewer && state.mode === "following") || resumingTail
      if (!pinTail) {
        const anchor = captureVisibleAnchor(getRoot(), props.items, props.viewportInsetEnd, props.virtualizerBridge)
        state = { mode: "detached", reason: state.mode === "detached" ? state.reason : "user", anchor }
      }
      const page: PaginationOp = { direction, beforeRows: props.messageRows, fillingViewport, pinTail, fetchingSeen: false }
      paginationByDirection[direction] = page; setPaginationPending(direction, true)
      return (request: MessageRequest | void) => {
        if (paginationByDirection[direction] !== page || !request) return
        if (!request.accepted) { paginationByDirection[direction] = null; setPaginationPending(direction, false); return }
        const receipt: NonNullable<PaginationOp["receipt"]> = { before: props.messageWindow }
        page.receipt = receipt
        const complete = (result: MessageRequestResult) => { if (paginationByDirection[direction] === page) { receipt.result = result; bumpRequestRevision() } }
        void request.completed.then(complete, () => complete({ status: "error" }))
      }
    },
    maybeReportAutomaticReading(effectiveReadReady: boolean) {
      if (!effectiveReadReady || (newOp && !newOp.loaded)) return
      if (automaticReadingEpoch === epoch || manualOriginEpoch === epoch) return
      reportReadingMessage(true)
    },
    dispose() {
      finishNewOp("retired"); clearSmoothSnapTimer(); cancelScrollBookkeeping()
      if (rafId !== null) { window.cancelAnimationFrame(rafId); rafId = null }
      if (fenceClearRaf !== null) { window.cancelAnimationFrame(fenceClearRaf); fenceClearRaf = null }
    },
  }
}

export function useConversationScroll(input: ConversationScrollInput) {
  const {
    items, messageRows, scopeKey, newDividerBefore, newDividerSeq, initialScrollReady, preserveInitialPresentation = false,
    positionDataState, targetPositionDataState, messageWindow, active = true, positioningActive = active,
    scrollToMessageId, initialPositionMessageId, positionEntry, positionScope, onScrollTargetPositioned,
    onScrollTargetCancelled, hasMoreNewer = false, isFetchingOlder = false, isFetchingNewer = false,
    presentVersion, presentRequest, presentPending = false, onJumpToPresent, localSubmitVersion,
    tailPaddingEnd = MESSAGE_RAIL_TAIL_PADDING_END_PX, viewportInsetEnd = 0, onInitialPositionSettled,
    onUserTakeover, newBoundaryOwner, onNewBoundaryReached, onReadingMessage, onReadingRange, virtualizerBridge,
  } = input

  const documentVisible = useSyncExternalStore(subscribeDocumentVisibility, getDocumentVisible, getServerDocumentVisible)
  const visible = positioningActive && documentVisible
  const hasMessages = items.some((item) => item.kind === "message")
  const dataState: MessagePositionState = positionDataState ?? (initialScrollReady ? (hasMessages ? "ready" : "empty") : "pending")
  const targetDataState: MessagePositionState = targetPositionDataState ?? dataState
  const firstMessageKey = firstMessageKeyOf(items)
  const tailMessageKey = items.findLast((item) => item.kind === "message")?.key

  const scrollRef = useRef<HTMLDivElement>(null)
  const [stores] = useState(() => {
    const uiStore = createStore<UiSnapshot>({
      committedEntry: positionEntry, committedScopeKey: scopeKey, positionOutcome: "pending", readReady: false, resumeValidated: true,
      olderPaginationPending: false, newerPaginationPending: false, stateRevision: 0, requestRevision: 0, mode: "following", pendingReadReady: false, positionedTarget: null,
      olderFillRetired: false,
    })
    const scrollIndicatorStore = createStore<ScrollIndicatorState>({ belowCount: 0, newDividerVisibility: "pending", readingTail: true })
    const initial: ResolvedProps = {
      ...input, messageRows: messageRows ?? items, dataState, targetDataState, preserveInitialPresentation, active, visible,
      entryChanged: false, hasMoreNewer, isFetchingOlder, isFetchingNewer, presentPending, tailPaddingEnd, viewportInsetEnd,
    }
    const engine = createScrollEngine(initial, uiStore, scrollIndicatorStore)
    return { uiStore, scrollIndicatorStore, engine }
  })
  const { uiStore, scrollIndicatorStore, engine } = stores
  const ui = useSelector(uiStore, (state) => state)
  const entryChanged = ui.committedEntry !== positionEntry || ui.committedScopeKey !== scopeKey

  useLayoutEffect(() => {
    engine.setRoot(scrollRef.current)
    engine.setProps({
      items, messageRows: messageRows ?? items, newDividerBefore, newDividerSeq, initialScrollReady, preserveInitialPresentation,
      positionDataState, targetPositionDataState, dataState, targetDataState, messageWindow, active, positioningActive, visible,
      entryChanged, scrollToMessageId, initialPositionMessageId, positionEntry, positionScope, onScrollTargetPositioned,
      onScrollTargetCancelled, hasMoreNewer, isFetchingOlder, isFetchingNewer, presentVersion, presentRequest, presentPending,
      onJumpToPresent, localSubmitVersion, tailPaddingEnd, viewportInsetEnd, onInitialPositionSettled, onUserTakeover,
      newBoundaryOwner, onNewBoundaryReached, onReadingMessage, onReadingRange, virtualizerBridge,
    })
  }, [
    active, dataState, engine, entryChanged, hasMoreNewer, initialPositionMessageId, initialScrollReady,
    isFetchingNewer, isFetchingOlder, items, localSubmitVersion, messageRows, messageWindow, newBoundaryOwner,
    newDividerBefore, newDividerSeq, onInitialPositionSettled, onJumpToPresent, onNewBoundaryReached,
    onReadingMessage, onReadingRange, onScrollTargetCancelled, onScrollTargetPositioned, onUserTakeover, positionDataState,
    positionEntry, positionScope, positioningActive, presentPending, presentRequest, presentVersion,
    preserveInitialPresentation, scrollToMessageId, tailPaddingEnd, targetDataState, targetPositionDataState,
    viewportInsetEnd, virtualizerBridge, visible,
  ])

  useLayoutEffect(() => {
    if (ui.committedEntry === positionEntry && ui.committedScopeKey === scopeKey) return
    uiStore.setState((cur) => (cur.committedEntry === positionEntry && cur.committedScopeKey === scopeKey ? cur : { ...cur, committedEntry: positionEntry, committedScopeKey: scopeKey }))
    engine.resetForEntry(firstMessageKey, tailMessageKey)
  }, [engine, firstMessageKey, positionEntry, scopeKey, tailMessageKey, ui.committedEntry, ui.committedScopeKey, uiStore])

  useLayoutEffect(() => { engine.syncVisibility(hasMessages) }, [dataState, engine, entryChanged, hasMessages, hasMoreNewer, initialScrollReady, isFetchingNewer, isFetchingOlder, positionEntry, presentPending, visible])
  useEffect(() => { engine.maybeResumePresentJump() }, [dataState, engine, hasMoreNewer, initialScrollReady, isFetchingNewer, isFetchingOlder, onJumpToPresent, positionEntry, presentPending, presentRequest, visible])
  useLayoutEffect(() => { engine.syncScrollTarget() }, [engine, initialScrollReady, scrollToMessageId, targetDataState, visible])
  useLayoutEffect(() => { engine.syncLocalSubmit(hasMessages) }, [engine, hasMessages, hasMoreNewer, isFetchingNewer, localSubmitVersion, presentRequest, visible])
  useLayoutEffect(() => { engine.syncAsyncOps(hasMessages) }, [dataState, engine, hasMessages, hasMoreNewer, initialScrollReady, isFetchingNewer, isFetchingOlder, items, messageRows, messageWindow, newDividerBefore, presentVersion, targetDataState, ui.requestRevision])
  useLayoutEffect(() => { engine.syncLayout(hasMessages, firstMessageKey, tailMessageKey) }, [dataState, engine, firstMessageKey, hasMessages, hasMoreNewer, initialPositionMessageId, initialScrollReady, isFetchingNewer, isFetchingOlder, items, messageWindow, preserveInitialPresentation, scrollToMessageId, tailMessageKey, tailPaddingEnd, targetDataState, ui.stateRevision, viewportInsetEnd, visible])
  useLayoutEffect(() => { const root = scrollRef.current; return root ? engine.attachDom(root) : undefined }, [engine])
  useNativeKeyboardSettle(({ deltaInsetPx }) => engine.onKeyboardSettle(deltaInsetPx))
  useEffect(() => () => engine.dispose(), [engine])
  useLayoutEffect(() => { engine.syncIndicators(false) }, [dataState, engine, hasMoreNewer, items, scrollToMessageId, tailPaddingEnd, ui.stateRevision, viewportInsetEnd, visible])

  const scrollToBottom = useCallback(() => engine.scrollToBottom(), [engine])
  const requestPresentPosition = useCallback((request?: MessageRequest | void, userInitiated = true) => engine.requestPresentPosition(request, userInitiated), [engine])
  const requestNewPosition = useCallback((id: string, load?: () => MessageRequest) => engine.requestNewPosition(id, load), [engine])
  const jumpTo = useCallback((messageId: string, behavior?: ScrollBehavior) => engine.jumpTo(messageId, behavior), [engine])
  const olderFillRetired = ui.olderFillRetired
  const captureOlderPageAnchor = useCallback(
    (fillingViewport?: boolean) => (
      !fillingViewport && olderFillRetired
        && (!scrollRef.current || scrollRef.current.clientHeight <= 0 || scrollRef.current.scrollHeight > scrollRef.current.clientHeight + 1)
        ? false as const
        : engine.capturePageAnchor("older", fillingViewport)
    ),
    [engine, olderFillRetired],
  )
  const captureNewerPageAnchor = useCallback(() => engine.capturePageAnchor("newer"), [engine])

  const awaitingTarget = !!scrollToMessageId && ui.positionedTarget !== scrollToMessageId
  const isSteady = ui.mode !== "jumping" && ui.positionOutcome !== "pending" && !ui.pendingReadReady
  const effectiveReadPositionReady = active && visible && dataState !== "pending" && dataState !== "error" && ui.resumeValidated && !entryChanged && ui.readReady
  const effectivePaginationEnabled = active && visible && dataState !== "pending" && dataState !== "error" && !entryChanged && isSteady && !awaitingTarget
  const effectiveUnderfillEnabled = active && visible && initialScrollReady && ui.readReady && !entryChanged && isSteady && !awaitingTarget && dataState !== "error"

  useEffect(() => { engine.maybeReportAutomaticReading(effectiveReadPositionReady) }, [effectiveReadPositionReady, engine, items, messageWindow, positionEntry, ui.positionOutcome, ui.stateRevision, visible])

  return {
    scrollRef,
    scrollIndicatorStore,
    scrollBridgeControl: engine.scrollBridgeControl,
    readPositionReady: effectiveReadPositionReady,
    paginationEnabled: effectivePaginationEnabled,
    underfillEnabled: effectiveUnderfillEnabled,
    paginationRequestPending: ui.olderPaginationPending || ui.newerPaginationPending,
    olderPaginationPending: ui.olderPaginationPending,
    newerPaginationPending: ui.newerPaginationPending,
    get belowCount() { return scrollIndicatorStore.get().belowCount },
    positionOutcome: ui.positionOutcome,
    jumpToPresentVisible: !!hasMoreNewer && (dataState === "ready" || ui.mode !== "following" || !!scrollToMessageId || !!initialPositionMessageId),
    scrollToBottom,
    requestPresentPosition, requestNewPosition, jumpTo,
    get newDividerVisibility() { return scrollIndicatorStore.get().newDividerVisibility },
    followingTail: !hasMoreNewer && ui.mode === "following",
    get readingTail() { return !hasMoreNewer && scrollIndicatorStore.get().readingTail },
    captureOlderPageAnchor,
    captureNewerPageAnchor,
  }
}
