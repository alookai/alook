import type { createStore } from "@tanstack/react-store"
import { computeBelowCount, type FlatItem } from "@/lib/community/message-list-items"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/conversation-layout"
import {
  MESSAGE_ID_SELECTOR,
  MESSAGE_ROW_INDEX_ATTR,
  MESSAGE_ROW_INDEX_SELECTOR,
  findFirstIndexedRowBelow,
  findIndexedRowRange,
  findLastIndexedRowAbove,
  findMessageRowsContainer,
  queryMessageBodyById,
  queryNewDivider,
  rowMessageBody,
} from "@/lib/community/conversation-dom-contract"
import type {
  MessagePositionState,
  MessageRequest,
  MessageRequestResult,
  NewPositionResult,
} from "@/lib/community/message-position"
import type { ConversationListScope } from "@/lib/community/conversation-qualification"

export type PositionOutcome = "pending" | "success" | "user-cancelled" | "cancelled" | "empty" | "error"
type ViewportResizeAnchor = "tail" | "start"
export type NewDividerVisibility = "above" | "visible" | "below" | "pending"

export type ScrollIndicatorState = {
  belowCount: number
  newDividerVisibility: NewDividerVisibility
  readingTail: boolean
}

export type ScrollIndicatorStore = ReturnType<typeof createStore<ScrollIndicatorState>>

export const TOUCH_DRAG_THRESHOLD_PX = 4

export function isInteractiveScrollTarget(target: EventTarget | null): boolean {
  return target instanceof Element
    && target.closest('button, a, input, textarea, select, [role="button"], [role="link"], [contenteditable="true"]') !== null
}

type ActiveDragGesture = {
  startY: number
  interactive: boolean
  dragged: boolean
}

type ConversationScrollState =
  | { mode: "pinned-to-bottom" }
  | { mode: "reading-history"; anchorId: string | null; anchorKey: string | null; viewportOffset: number; firstMessageKey: string | null }
  | { mode: "jumping-to-target"; kind: "message" | "new" | "present"; targetId: string | null; align: "center" | "start" | "end"; behavior: ScrollBehavior; notifyTarget: boolean }

interface ResolveViewportResizeAnchorInput {
  previousClientHeight: number
  nextClientHeight: number
  previousScrollHeight: number
  nextScrollHeight: number
  previousScrollTop: number
  atBottom?: boolean
}

interface ViewportResizeAnchorResult {
  anchor: ViewportResizeAnchor
  scrollTop: number
  distanceToEnd: number
}

export type CapturedAnchor = {
  anchorId: string
  anchorKey: string | null
  viewportOffset: number
  firstMessageKey: string | null
}

type ScrollGeometrySnapshot = {
  clientHeight: number
  clientWidth: number
  scrollHeight: number
  scrollTop: number
  tailPaddingEnd: number
}

export type PaginationState = {
  direction: "older" | "newer"
  beforeRows: object
  fillingViewport?: boolean
  pinTail?: boolean
  fetchingSeen: boolean
  receipt?: { result?: MessageRequestResult; before?: object }
}

export type NewOperation = {
  epoch: number
  id: string
  priorTarget: string | null
  loaded: boolean
  window?: object
  wasPinned: boolean
  wasFollowSuspended: boolean
  cancel?: () => void
  finish: (result: NewPositionResult) => void
}

export type PresentOperation = {
  epoch: number
  userInitiated: boolean
  allowAttachedTail: boolean
  fetchingSeen: boolean
  receipt?: { result?: MessageRequestResult; before?: object }
}

export type ScrollUiState = {
  committedEntry: object | null | undefined
  positionOutcome: PositionOutcome
  readReady: boolean
  resumeValidated: boolean
  paginationDirection: "older" | "newer" | null
  stateRevision: number
  requestRevision: number
  mode: ConversationScrollState["mode"]
  pendingReadReady: boolean
  positionedTarget: string | null
  followSuspended: boolean
  followingTail: boolean
}

export type ConversationScrollPropsSnapshot = {
  items: FlatItem[]
  messageRows: object
  dataState: MessagePositionState
  targetDataState: MessagePositionState
  initialScrollReady: boolean
  preserveInitialPresentation: boolean
  messageWindow: object | undefined
  hasMoreNewer: boolean
  isFetchingOlder: boolean
  isFetchingNewer: boolean
  visible: boolean
  active: boolean
  entryChanged: boolean
  positionEntry: object | null | undefined
  positionScope: ConversationListScope | undefined
  scrollToMessageId: string | null | undefined
  newDividerBefore: string | undefined
  newDividerSeq: number | undefined
  newBoundaryOwner: object | undefined
  viewportInsetEnd: number
  tailPaddingEnd: number
  onScrollTargetPositioned: ((id: string) => void) | undefined
  onScrollTargetCancelled: ((id: string) => void) | undefined
  onInitialPositionSettled: ((outcome: PositionOutcome) => void) | undefined
  onUserTakeover: (() => void) | undefined
  onNewBoundaryReached: ((boundary: { id: string; entry: object | null | undefined; owner: object | undefined; epoch: number }) => void) | undefined
  onReadingMessage: ((messageId: string) => void) | undefined
  onJumpToPresent: (() => MessageRequest | void) | undefined
  presentPending: boolean
  presentRequest: MessageRequest | null | undefined
}

export type ConversationScrollRuntime = {
  propsRef: { current: ConversationScrollPropsSnapshot }
  stateRef: { current: ConversationScrollState }
  epochRef: { current: number }
  manualOriginEpochRef: { current: number | null }
  presentOriginEpochRef: { current: number | null }
  initialSettledRef: { current: boolean }
  entryResolvedRef: { current: boolean }
  pendingReadReadyRef: { current: boolean }
  followSuspendedRef: { current: boolean }
  readingNewRef: { current: boolean }
  followingTailRef: { current: boolean }
  readingTailRef: { current: boolean }
  upwardIntentRef: { current: boolean }
  suspendedTailRef: { current: { epoch: number; entry: object | null | undefined; root: HTMLDivElement } | null }
  targetIntentRef: { current: string | null }
  positionedTargetRef: { current: string | null }
  presentOpRef: { current: PresentOperation | null }
  newOpRef: { current: NewOperation | null }
  paginationRef: { current: PaginationState | null }
  olderFillRetiredRef: { current: boolean }
  consumedPresentVersionRef: { current: number }
  consumedLocalSubmitVersionRef: { current: number }
  prevFirstKeyRef: { current: string | null }
  prevTailKeyRef: { current: string | undefined }
  prevDataStateRef: { current: MessagePositionState }
  prevGeometryRef: { current: ScrollGeometrySnapshot | null }
  programmaticScrollRef: { current: { target: number; smooth: boolean } | null }
  activeTouchRef: { current: ActiveDragGesture | null }
  activePointersRef: { current: Map<number, ActiveDragGesture> }
  lastReportedReadingRef: {
    current: {
      entry: object | null | undefined
      scope: ConversationListScope | undefined
      window: object | undefined
      messageId: string
    } | null
  }
  automaticReadingEpochRef: { current: number | null }
  dividerVisibilityRef: { current: NewDividerVisibility }
  positionOutcomeRef: { current: PositionOutcome }
  readReadyRef: { current: boolean }
  rafRef: { current: number | null }
  scheduleCheckRef: { current: () => void }
}

export function resolveViewportResizeAnchor({
  previousClientHeight,
  nextClientHeight,
  previousScrollHeight,
  nextScrollHeight,
  previousScrollTop,
  atBottom = false,
}: ResolveViewportResizeAnchorInput): ViewportResizeAnchorResult {
  const distanceToEnd = Math.max(0, previousScrollHeight - previousClientHeight - previousScrollTop)
  const viewportGrowth = Math.max(0, nextClientHeight - previousClientHeight)
  const anchor: ViewportResizeAnchor = atBottom || distanceToEnd <= Math.max(CONVERSATION_TAIL_SPACE_PX, viewportGrowth)
    ? "tail"
    : "start"
  const maxScrollTop = Math.max(0, nextScrollHeight - nextClientHeight)
  const requestedScrollTop = anchor === "tail" ? maxScrollTop - distanceToEnd : previousScrollTop
  return {
    anchor,
    scrollTop: Math.max(0, Math.min(requestedScrollTop, maxScrollTop)),
    distanceToEnd,
  }
}

export function measureMessageRow(element: Element): number {
  const row = element as HTMLElement
  return Math.ceil(Math.max(element.getBoundingClientRect().height, row.scrollHeight))
}

export function findMessageIndex(items: FlatItem[], messageId: string): number | null {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item.kind === "message" && item.m.id === messageId) return i
  }
  return null
}

export function findMountScrollTargetIndex(items: FlatItem[], newDividerBefore: string): number | null {
  const divider = items.findIndex((item) => item.kind === "divider" && item.newDivider && item.messageId === newDividerBefore)
  return divider >= 0 ? divider : findMessageIndex(items, newDividerBefore)
}

export function firstMessageKeyOf(items: FlatItem[]): string | null {
  return items.find((item) => item.kind === "message")?.key ?? null
}

export function clampScrollTop(root: HTMLElement, value: number): number {
  const max = Math.max(0, root.scrollHeight - root.clientHeight)
  return Math.max(0, Math.min(value, max))
}

export function distanceFromEnd(root: HTMLElement): number {
  return Math.max(0, root.scrollHeight - root.clientHeight - root.scrollTop)
}

export function messageContentBounds(element: HTMLElement | null) {
  if (!element) return null
  const rect = element.getBoundingClientRect()
  if (rect.height <= 0) return null
  const overflow = window.getComputedStyle(element).overflowY
  const height = overflow === "visible" || overflow === "" ? measureMessageRow(element) : rect.height
  return { top: rect.top, bottom: rect.top + height, height }
}

export function computeLoadedBelowCount(items: FlatItem[], root: HTMLDivElement | null, viewportInsetEnd: number): number {
  if (!root || root.clientHeight <= 0 || items.length === 0) return 0
  if (distanceFromEnd(root) <= CONVERSATION_TAIL_SPACE_PX) return 0
  const viewportBottom = root.getBoundingClientRect().bottom - viewportInsetEnd
  const rowsEl = findMessageRowsContainer(root)
  if (rowsEl && rowsEl.children.length > 0) {
    const children = rowsEl.children
    const range = findIndexedRowRange(children)
    if (range) {
      let lastIndex = findLastIndexedRowAbove(children, range.firstIdx, range.lastIdx, viewportBottom - 0.5)
      while (lastIndex >= range.firstIdx) {
        const wrapper = children[lastIndex] as HTMLElement
        if (!wrapper.hasAttribute(MESSAGE_ROW_INDEX_ATTR)) {
          lastIndex -= 1
          continue
        }
        const rect = wrapper.getBoundingClientRect()
        if (rect.height > 0 && rect.top < viewportBottom - 0.5) {
          const idx = Number(wrapper.dataset.index)
          return computeBelowCount(items, Number.isInteger(idx) ? idx : lastIndex)
        }
        lastIndex -= 1
      }
    }
    return computeBelowCount(items, -1)
  }
  let lastVisibleIndex = -1
  for (const wrapper of root.querySelectorAll<HTMLElement>(MESSAGE_ROW_INDEX_SELECTOR)) {
    const rect = wrapper.getBoundingClientRect()
    if (rect.height <= 0) continue
    if (rect.top < viewportBottom - 0.5) {
      const idx = Number(wrapper.dataset.index)
      if (Number.isInteger(idx) && idx > lastVisibleIndex) lastVisibleIndex = idx
    }
  }
  return computeBelowCount(items, lastVisibleIndex)
}

export function captureVisibleAnchor(
  root: HTMLDivElement | null,
  items: FlatItem[],
  viewportInsetEnd: number,
): CapturedAnchor | null {
  if (!root || root.clientHeight <= 0) return null
  const viewport = root.getBoundingClientRect()
  const firstMessageKey = firstMessageKeyOf(items)
  const rowsEl = findMessageRowsContainer(root)
  if (rowsEl && rowsEl.children.length > 0) {
    const children = rowsEl.children
    const range = findIndexedRowRange(children)
    if (range) {
      const firstCandidate = findFirstIndexedRowBelow(children, range.firstIdx, range.lastIdx, viewport.top)
      const startIndex = Math.max(range.firstIdx, firstCandidate - 2)
      let fallback: CapturedAnchor | null = null
      for (let i = startIndex; i <= range.lastIdx; i++) {
        const wrapper = children[i] as HTMLElement
        const body = rowMessageBody(wrapper)
        const id = body?.dataset.msgId
        if (!id) continue
        const bounds = messageContentBounds(body)
        if (!bounds) continue
        const rawIdx = Number(wrapper.dataset.index)
        const idx = Number.isInteger(rawIdx) && items[rawIdx]?.kind === "message" && items[rawIdx].m.id === id
          ? rawIdx
          : findMessageIndex(items, id)
        if (bounds.bottom > viewport.top + 1 && bounds.top < viewport.bottom - viewportInsetEnd - 1) {
          return {
            anchorId: id,
            anchorKey: idx !== null ? items[idx].key : null,
            viewportOffset: bounds.top - viewport.top,
            firstMessageKey,
          }
        }
        if (!fallback && bounds.bottom > viewport.top) {
          fallback = {
            anchorId: id,
            anchorKey: idx !== null ? items[idx].key : null,
            viewportOffset: bounds.top - viewport.top,
            firstMessageKey,
          }
        }
        if (bounds.top >= viewport.bottom - viewportInsetEnd - 1) {
          break
        }
      }
      return fallback
    }
    return null
  }
  for (const body of root.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR)) {
    const id = body.dataset.msgId
    if (!id) continue
    const bounds = messageContentBounds(body)
    if (!bounds) continue
    if (bounds.bottom > viewport.top + 1 && bounds.top < viewport.bottom - viewportInsetEnd - 1) {
      const idx = findMessageIndex(items, id)
      return {
        anchorId: id,
        anchorKey: idx !== null ? items[idx].key : null,
        viewportOffset: bounds.top - viewport.top,
        firstMessageKey,
      }
    }
  }
  for (const body of root.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR)) {
    const id = body.dataset.msgId
    if (!id) continue
    const bounds = messageContentBounds(body)
    if (!bounds) continue
    if (bounds.bottom > viewport.top) {
      const idx = findMessageIndex(items, id)
      return {
        anchorId: id,
        anchorKey: idx !== null ? items[idx].key : null,
        viewportOffset: bounds.top - viewport.top,
        firstMessageKey,
      }
    }
  }
  return null
}

export function computeTargetScrollTop(
  root: HTMLDivElement,
  kind: "message" | "new" | "present",
  targetId: string | null,
  align: "center" | "start" | "end",
  viewportInsetEnd: number,
): { top: number; targetEl: HTMLElement | null } | null {
  if (kind === "present" || align === "end") {
    return { top: Math.max(0, root.scrollHeight - root.clientHeight), targetEl: null }
  }
  if (!targetId) return null
  const body = queryMessageBodyById(root, targetId)
  const targetEl = kind === "new" ? (queryNewDivider(root, targetId) ?? body) : body
  if (!targetEl) return null
  const rootRect = root.getBoundingClientRect()
  const rect = targetEl.getBoundingClientRect()
  if (rect.height <= 0 || root.clientHeight <= 0) return null
  const absTop = root.scrollTop + (rect.top - rootRect.top)
  if (align === "start") {
    return { top: clampScrollTop(root, absTop), targetEl }
  }
  const usableHeight = Math.max(1, root.clientHeight - viewportInsetEnd)
  const centered = absTop - (usableHeight - rect.height) / 2
  return { top: clampScrollTop(root, centered), targetEl }
}

export function computeNewDividerVisibility(
  root: HTMLDivElement | null,
  ctx: Pick<
    ConversationScrollPropsSnapshot,
    "items" | "newDividerBefore" | "newDividerSeq" | "visible" | "dataState" | "viewportInsetEnd"
  >,
): NewDividerVisibility {
  const id = ctx.newDividerBefore
  if (!root || !id || !ctx.visible || ctx.dataState === "pending" || ctx.dataState === "error" || root.clientHeight <= 0 || root.clientWidth <= 0) {
    return "pending"
  }
  const divider = queryNewDivider(root, id)
  const viewport = root.getBoundingClientRect()
  if (divider) {
    const rect = divider.getBoundingClientRect()
    if (rect.height > 0 && rect.width > 0 && viewport.height > 0 && viewport.width > 0) {
      if (rect.bottom <= viewport.top) return "above"
      if (rect.top >= viewport.bottom - ctx.viewportInsetEnd) return "below"
      if (rect.right > viewport.left && rect.left < viewport.right) return "visible"
    }
    return "pending"
  }
  const idx = findMountScrollTargetIndex(ctx.items, id)
  if (idx !== null) {
    const body = queryMessageBodyById(root, id)
    if (body) {
      const rect = body.getBoundingClientRect()
      if (rect.bottom <= viewport.top) return "above"
      if (rect.top >= viewport.bottom - ctx.viewportInsetEnd) return "below"
      return "visible"
    }
    return "pending"
  }
  if (ctx.newDividerSeq !== undefined) {
    let minSeq = Infinity
    let maxSeq = -Infinity
    for (const item of ctx.items) {
      if (item.kind === "message" && item.m.seq !== undefined) {
        if (item.m.seq < minSeq) minSeq = item.m.seq
        if (item.m.seq > maxSeq) maxSeq = item.m.seq
      }
    }
    if (minSeq <= maxSeq) {
      if (ctx.newDividerSeq < minSeq) return "above"
      if (ctx.newDividerSeq > maxSeq) return "below"
    }
  }
  return "pending"
}

export function subscribeDocumentVisibility(onStoreChange: () => void) {
  if (typeof document === "undefined") return () => {}
  document.addEventListener("visibilitychange", onStoreChange)
  return () => document.removeEventListener("visibilitychange", onStoreChange)
}

export function getDocumentVisible() {
  return typeof document === "undefined" || document.visibilityState !== "hidden"
}

export function getServerDocumentVisible() {
  return true
}
