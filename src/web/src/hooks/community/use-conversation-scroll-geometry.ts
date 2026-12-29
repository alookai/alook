import type { createStore } from "@tanstack/react-store"
import { computeBelowCount, MESSAGE_ROW_VERTICAL_PADDING_PX, type FlatItem } from "@/lib/community/messages/message-list-items"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/navigation/conversation-layout"
import {
  MESSAGE_ID_SELECTOR,
  MESSAGE_ROW_INDEX_ATTR,
  MESSAGE_ROW_INDEX_SELECTOR,
  findFirstIndexedRowBelow,
  findIndexedRowRange,
  findLastIndexedRowAbove,
  findMessageRowsContainer,
  queryMessageBodyById,
  queryRowByKey,
  rowMessageBody,
} from "@/lib/community/navigation/conversation-dom-contract"
import type { MessagePositionState, MessageRequest, MessageRequestResult } from "@/lib/community/messages/message-position"
import type { ConversationListScope } from "@/lib/community/navigation/conversation-qualification"

export type PositionOutcome = "pending" | "success" | "user-cancelled" | "cancelled" | "empty" | "error"
export type TrackedMessageVisibility = "none" | "above" | "visible" | "below"
export type ScrollIndicatorState = { belowCount: number; trackedMessageVisibility: TrackedMessageVisibility; readingTail: boolean }
export type ScrollIndicatorStore = ReturnType<typeof createStore<ScrollIndicatorState>>
export type ReadingAnchor = { anchorId: string; anchorKey: string | null; viewportOffset: number; firstMessageKey: string | null }
export type ScrollGeometrySnapshot = { clientHeight: number; clientWidth: number; scrollHeight: number; scrollTop: number; tailPaddingEnd: number }
export type SyncedLayoutSnapshot = {
  root: HTMLDivElement
  mode: "following" | "detached"
  itemsLength: number
  firstKey: string | null
  tailKey: string | undefined
  totalSize: number
  tailPaddingEnd: number
  viewportInsetEnd: number
  dataState: MessagePositionState
  hasMoreNewer: boolean
  trackedMessageId: string | null | undefined
}
export type ReconcileTrigger = "layout-append" | "layout-prepend" | "viewport-resize" | "footer-resize" | "content-resize" | "keyboard-settle" | "resume" | "jump"
export type DragAnchorAdjustment =
  | { kind: "compensate"; delta: number }
  | { kind: "update-first-key"; firstKey: string | null }
  | { kind: "none" }

export type VirtualizerItemBounds = {
  index?: number
  start: number
  end: number
  size: number
}

export type VirtualizerScrollBridge = {
  getTotalSize: () => number
  getListTopOffset: () => number
  getItemBounds: (index: number) => VirtualizerItemBounds | null
  findLastIndexAbove: (contentOffset: number) => number
  findFirstMessageAtOrBelow: (contentOffset: number) => number | null
  estimatePrefixHeight: (items: readonly FlatItem[], count: number) => number
  syncScrollOffset: (offset: number) => void
  setTransientPinKeys: (keys: readonly string[]) => void
  hasWarmObservedRect?: () => boolean
  syncObservedRect?: (width: number, height: number) => void
  getViewportHeight?: () => number | null
}

export type ScrollState =
  | { mode: "following"; tailOffsetPx: number }
  | { mode: "detached"; reason: "user" | "target"; anchor: ReadingAnchor | null }
  | { mode: "jumping"; kind: "initial" | "present" | "message"; targetId: string | null; align: "center" | "start" | "end"; behavior: ScrollBehavior; notifyTarget: boolean; deadlineAt?: number }

export const TOUCH_DRAG_THRESHOLD_PX = 4
export const WHEEL_UPWARD_THRESHOLD_PX = 4
export const PHYSICAL_BOTTOM_TOLERANCE_PX = 2

export function isInteractiveScrollTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('button, a, input, textarea, select, [role="button"], [role="link"], [contenteditable="true"]') !== null
}

export function isInteractiveKeyboardTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('input, textarea, select, button, [contenteditable], [role="textbox"], [role="listbox"]') !== null
}

export function canScrollableDescendantScrollUp(target: EventTarget | null, root: HTMLElement): boolean {
  for (let node = target instanceof Element ? target : null; node && node !== root; node = node.parentElement) {
    if (node instanceof HTMLElement && node.scrollTop > 0 && node.scrollHeight > node.clientHeight + 1) {
      const overflowY = window.getComputedStyle(node).overflowY
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return true
    }
  }
  return false
}

export function measureMessageRow(element: Element): number {
  return Math.ceil(Math.max(element.getBoundingClientRect().height, (element as HTMLElement).scrollHeight))
}

export function findMessageIndex(items: FlatItem[], messageId: string): number | null {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item.kind === "message" && item.m.id === messageId) return i
    if ((item.kind === "bot_error_fold" || item.kind === "message_chain_fold") && !item.expanded && item.hiddenMessageIds.includes(messageId)) return i
  }
  return null
}

export function firstMessageKeyOf(items: FlatItem[]): string | null {
  return items.find((item) => item.kind === "message")?.key ?? null
}

export function leadingStateOf(items: FlatItem[]): "hidden" | "loading" | "hero" | null {
  const first = items[0]
  if (first?.kind !== "leading") return null
  if (first.hidden || first.leadingState === "hidden") return "hidden"
  return first.leadingState === "loading" ? "loading" : "hero"
}

export function isLeadingFirstKeyFoldTransition(
  items: readonly FlatItem[],
  prevFirstKey: string | null,
  currentFirstKey: string | null,
): boolean {
  if (!prevFirstKey || !currentFirstKey || prevFirstKey === currentFirstKey) return false
  const firstMsgIdx = items.findIndex((item) => item.kind === "message")
  if (firstMsgIdx < 0) return false
  const firstMsg = items[firstMsgIdx]!
  let sawDividerAfterFirstMsg = false
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    if (i > firstMsgIdx && item.kind === "divider" && Boolean(item.dateLabel)) {
      sawDividerAfterFirstMsg = true
      continue
    }
    if (item.kind !== "message_chain_fold" && item.kind !== "bot_error_fold") continue
    if (!item.expanded) {
      const firstHiddenId = item.hiddenMessageIds[0]
      if (!firstHiddenId || `msg:id:${firstHiddenId}` !== prevFirstKey) continue
      if (i < firstMsgIdx) return true
      if (!sawDividerAfterFirstMsg && item.kind === "message_chain_fold" && Boolean(item.replyTo)) return true
      continue
    }
    if (i < firstMsgIdx && firstMsg.kind === "message" && firstMsg.key === currentFirstKey && item.hiddenMessageIds.includes(firstMsg.m.id)) {
      const hidden = new Set(item.hiddenMessageIds)
      for (let j = firstMsgIdx + 1; j < items.length; j += 1) {
        const next = items[j]!
        if (next.kind !== "message" || hidden.has(next.m.id)) continue
        return next.key === prevFirstKey
      }
    }
  }
  return false
}

export function readScrollGeometry(root: HTMLDivElement, tailPaddingEnd: number): ScrollGeometrySnapshot {
  return {
    clientHeight: root.clientHeight,
    clientWidth: root.clientWidth,
    scrollHeight: root.scrollHeight,
    scrollTop: root.scrollTop,
    tailPaddingEnd,
  }
}

export function estimatePrependPrefixDelta(
  items: readonly FlatItem[],
  previousFirstKey: string | null | undefined,
  bridge: VirtualizerScrollBridge | undefined,
): number {
  if (!bridge || !previousFirstKey) return 0
  const movedFirstIdx = items.findIndex((item) => item.key === previousFirstKey)
  if (movedFirstIdx <= 0) return 0
  const prefixDelta = bridge.estimatePrefixHeight(items, movedFirstIdx)
  return prefixDelta > 0.5 ? prefixDelta : 0
}

export function buildSyncedLayoutSnapshot(params: {
  root: HTMLDivElement
  mode: ScrollState["mode"]
  entryResolved: boolean
  firstKey: string | null
  tailKey: string | undefined
  props: Pick<
    ResolvedConversationScrollProps,
    "items" | "virtualizerBridge" | "tailPaddingEnd" | "viewportInsetEnd" | "dataState" | "hasMoreNewer" | "trackedMessageId"
  >
}): SyncedLayoutSnapshot | null {
  const { root, mode, entryResolved, firstKey, tailKey, props } = params
  if (!props.virtualizerBridge || !entryResolved || (mode !== "following" && mode !== "detached")) return null
  const totalSize = props.virtualizerBridge.getTotalSize()
  if (totalSize < 0) return null
  return {
    root,
    mode,
    itemsLength: props.items.length,
    firstKey,
    tailKey,
    totalSize,
    tailPaddingEnd: props.tailPaddingEnd,
    viewportInsetEnd: props.viewportInsetEnd,
    dataState: props.dataState,
    hasMoreNewer: props.hasMoreNewer,
    trackedMessageId: props.trackedMessageId,
  }
}

export type ActiveDrag = { startY: number; interactive: boolean; draggedUp: boolean; draggedDown: boolean }
export type WriteFence = { top: number; generation: number; at: number; smooth: boolean }
export type PaginationOp = { direction: "older" | "newer"; beforeRows: object; fillingViewport?: boolean; pinTail?: boolean; fetchingSeen: boolean; receipt?: { result?: MessageRequestResult; before?: object } }
export type PresentOp = { epoch: number; userInitiated: boolean; allowAttachedTail: boolean; fetchingSeen: boolean; receipt?: { result?: MessageRequestResult; before?: object } }
export type UiSnapshot = {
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

export function resolveClampDrop(baselineTotalSize: number | null, minTotalSizeSinceSnapshot: number | null): number {
  return baselineTotalSize !== null && minTotalSizeSinceSnapshot !== null
    ? Math.max(0, baselineTotalSize - minTotalSizeSinceSnapshot)
    : 0
}

export function evaluateScrollWriteFence(
  fence: WriteFence | null,
  scrollTop: number,
  prevTop: number,
  delta: number,
  tolerancePx: number,
): "none" | "instant-own" | "smooth-landed" | "smooth-inflight" | "broken" {
  if (!fence) return "none"
  if (!fence.smooth) return Math.abs(scrollTop - fence.top) <= tolerancePx ? "instant-own" : "broken"
  if (Math.abs(scrollTop - fence.top) <= 1) return "smooth-landed"
  const inFlight = (fence.top >= prevTop && delta >= -0.5 && scrollTop <= fence.top + 1)
    || (fence.top <= prevTop && delta <= 0.5 && scrollTop >= fence.top - 1)
  return inFlight ? "smooth-inflight" : "broken"
}

export function isUpwardScrollAwayFromTailGeometry(
  prevGeo: ScrollGeometrySnapshot | null,
  geo: ScrollGeometrySnapshot,
  tailPaddingEnd: number,
  maxClampDrop = 0,
): boolean {
  if (!prevGeo) return false
  const dist = Math.max(0, geo.scrollHeight - geo.clientHeight - geo.scrollTop)
  return (
    prevGeo.clientHeight === geo.clientHeight
    && prevGeo.clientWidth === geo.clientWidth
    && prevGeo.tailPaddingEnd === tailPaddingEnd
    && geo.scrollHeight > geo.clientHeight + 1
    && geo.scrollTop < Math.max(0, prevGeo.scrollTop - maxClampDrop) - 0.5
    && dist > CONVERSATION_TAIL_SPACE_PX
  )
}

export function clampScrollTop(root: HTMLElement, value: number): number {
  return Math.max(0, Math.min(value, Math.max(0, root.scrollHeight - root.clientHeight)))
}

export function distanceFromEnd(root: HTMLElement): number {
  return Math.max(0, root.scrollHeight - root.clientHeight - root.scrollTop)
}

export function messageContentBounds(element: HTMLElement | null) {
  if (!element) return null
  const rect = element.getBoundingClientRect()
  if (rect.height <= 0) return null
  return { top: rect.top, bottom: rect.bottom, height: rect.height }
}

export function computeLoadedBelowCount(
  items: FlatItem[],
  root: HTMLDivElement | null,
  viewportInsetEnd: number,
  bridge?: VirtualizerScrollBridge,
  knownGeo?: Pick<ScrollGeometrySnapshot, "clientHeight" | "scrollHeight" | "scrollTop"> | null,
): number {
  if (!root || items.length === 0) return 0
  const clientHeight = knownGeo ? knownGeo.clientHeight : root.clientHeight
  if (clientHeight <= 0) return 0
  const scrollHeight = knownGeo ? knownGeo.scrollHeight : root.scrollHeight
  const scrollTop = knownGeo ? knownGeo.scrollTop : root.scrollTop
  if (Math.max(0, scrollHeight - clientHeight - scrollTop) <= CONVERSATION_TAIL_SPACE_PX) return 0
  if (bridge) {
    const listTopOffset = knownGeo
      ? Math.max(0, clientHeight - bridge.getTotalSize())
      : bridge.getListTopOffset()
    const visibleBottomInList = scrollTop + clientHeight - viewportInsetEnd - listTopOffset - 0.5
    return computeBelowCount(items, bridge.findLastIndexAbove(visibleBottomInList))
  }
  const cutoff = root.getBoundingClientRect().bottom - viewportInsetEnd - 0.5
  const rowsEl = findMessageRowsContainer(root)
  if (rowsEl && rowsEl.children.length > 0) {
    const children = rowsEl.children
    const range = findIndexedRowRange(children)
    if (range) {
      for (let i = findLastIndexedRowAbove(children, range.firstIdx, range.lastIdx, cutoff); i >= range.firstIdx; i -= 1) {
        const wrapper = children[i] as HTMLElement
        if (!wrapper.hasAttribute(MESSAGE_ROW_INDEX_ATTR)) continue
        const rect = wrapper.getBoundingClientRect()
        if (rect.height > 0 && rect.top < cutoff) {
          const idx = Number(wrapper.dataset.index)
          return computeBelowCount(items, Number.isInteger(idx) ? idx : i)
        }
      }
    }
    return computeBelowCount(items, -1)
  }
  let lastVisible = -1
  for (const wrapper of root.querySelectorAll<HTMLElement>(MESSAGE_ROW_INDEX_SELECTOR)) {
    const rect = wrapper.getBoundingClientRect()
    if (rect.height > 0 && rect.top < cutoff) {
      const idx = Number(wrapper.dataset.index)
      if (Number.isInteger(idx) && idx > lastVisible) lastVisible = idx
    }
  }
  return computeBelowCount(items, lastVisible)
}

export function resolveAnchorBounds(
  root: HTMLDivElement,
  props: { items: FlatItem[]; virtualizerBridge?: VirtualizerScrollBridge },
  anchor: ReadingAnchor,
) {
  const el = (anchor.anchorId ? queryMessageBodyById(root, anchor.anchorId) : null)
    ?? (anchor.anchorKey ? queryRowByKey(root, anchor.anchorKey) : null)
  if (el) return messageContentBounds(el)
  const idx = (anchor.anchorId ? findMessageIndex(props.items, anchor.anchorId) : null)
    ?? (anchor.anchorKey ? props.items.findIndex((item) => item.key === anchor.anchorKey) : -1)
  if (idx !== null && idx >= 0) {
    const item = props.items[idx]
    if (item && (item.kind === "message_chain_fold" || item.kind === "bot_error_fold")) {
      const foldEl = queryRowByKey(root, item.key)
      if (foldEl) return messageContentBounds(foldEl)
    }
    if (props.virtualizerBridge) {
      const bounds = props.virtualizerBridge.getItemBounds(idx)
      if (bounds && bounds.size > 0) {
        const padTop = item?.kind === "message" ? (item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX) : 0
        const padBottom = item?.kind === "message" ? (item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX) : 0
        const rootTop = root.getBoundingClientRect().top
        const listTopOffset = props.virtualizerBridge.getListTopOffset()
        const top = rootTop + listTopOffset + bounds.start + padTop - root.scrollTop
        const height = Math.max(1, bounds.size - padTop - padBottom)
        return { top, bottom: top + height, height }
      }
    }
  }
  return null
}

export function captureRowKeyAnchor(
  root: HTMLDivElement | null,
  items: FlatItem[],
  rowKey: string,
  bridge?: VirtualizerScrollBridge,
): ReadingAnchor | null {
  if (!root || root.clientHeight <= 0 || !rowKey) return null
  const probe: ReadingAnchor = { anchorId: "", anchorKey: rowKey, viewportOffset: 0, firstMessageKey: firstMessageKeyOf(items) }
  const bounds = resolveAnchorBounds(root, { items, virtualizerBridge: bridge }, probe)
  if (!bounds) return null
  return { ...probe, viewportOffset: bounds.top - root.getBoundingClientRect().top }
}

export function captureBridgeAnchor(
  root: HTMLDivElement | null,
  items: FlatItem[],
  bridge?: VirtualizerScrollBridge,
): ReadingAnchor | null {
  if (!root || root.clientHeight <= 0 || !bridge) return null
  const listTopOffset = bridge.getListTopOffset()
  const idx = bridge.findFirstMessageAtOrBelow(root.scrollTop - listTopOffset)
  if (idx === null) return null
  const item = items[idx]
  const bounds = bridge.getItemBounds(idx)
  if (!item || item.kind !== "message" || !bounds) return null
  const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  return {
    anchorId: item.m.id,
    anchorKey: item.key,
    viewportOffset: (listTopOffset + bounds.start + padTop) - root.scrollTop,
    firstMessageKey: firstMessageKeyOf(items),
  }
}

export function captureVisibleAnchor(
  root: HTMLDivElement | null,
  items: FlatItem[],
  viewportInsetEnd: number,
  bridge?: VirtualizerScrollBridge,
): ReadingAnchor | null {
  if (!root || root.clientHeight <= 0) return null
  const viewport = root.getBoundingClientRect()
  const bottomLimit = viewport.bottom - viewportInsetEnd - 1
  const firstMessageKey = firstMessageKeyOf(items)
  const makeEntry = (id: string, top: number, rawIdx?: number): ReadingAnchor => {
    const idx = rawIdx !== undefined && Number.isInteger(rawIdx) && items[rawIdx]?.kind === "message" && items[rawIdx].m.id === id
      ? rawIdx
      : findMessageIndex(items, id)
    return { anchorId: id, anchorKey: idx !== null ? items[idx].key : null, viewportOffset: top - viewport.top, firstMessageKey }
  }
  const fallbackFromBridge = (): ReadingAnchor | null => captureBridgeAnchor(root, items, bridge)
  const rowsEl = findMessageRowsContainer(root)
  if (rowsEl && rowsEl.children.length > 0) {
    const range = findIndexedRowRange(rowsEl.children)
    if (!range) return fallbackFromBridge()
    let fallback: ReadingAnchor | null = null
    for (let i = Math.max(range.firstIdx, findFirstIndexedRowBelow(rowsEl.children, range.firstIdx, range.lastIdx, viewport.top) - 2); i <= range.lastIdx; i++) {
      const wrapper = rowsEl.children[i] as HTMLElement
      const body = rowMessageBody(wrapper)
      const id = body?.dataset.msgId
      const bounds = id ? messageContentBounds(body) : null
      if (!id || !bounds) continue
      const entry = makeEntry(id, bounds.top, Number(wrapper.dataset.index))
      if (bounds.bottom > viewport.top + 1 && bounds.top < bottomLimit) return entry
      if (!fallback && bounds.bottom > viewport.top && bounds.top < viewport.bottom) fallback = entry
      if (bounds.top >= bottomLimit) break
    }
    return fallback ?? fallbackFromBridge()
  }
  let fallback: ReadingAnchor | null = null
  for (const body of root.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR)) {
    const id = body.dataset.msgId
    const bounds = id ? messageContentBounds(body) : null
    if (!id || !bounds) continue
    const entry = makeEntry(id, bounds.top)
    if (bounds.bottom > viewport.top + 1 && bounds.top < bottomLimit) return entry
    if (!fallback && bounds.bottom > viewport.top && bounds.top < viewport.bottom) fallback = entry
  }
  return fallback ?? fallbackFromBridge()
}

export function captureBottomVisibleMessageId(
  root: HTMLDivElement | null,
  items: FlatItem[],
  viewportInsetEnd: number,
  bridge?: VirtualizerScrollBridge,
): string | null {
  if (!root || root.clientHeight <= 0 || items.length === 0) return null
  if (bridge) {
    const listTopOffset = bridge.getListTopOffset()
    const visibleTopInList = root.scrollTop - listTopOffset + 1
    const visibleBottomInList = root.scrollTop + root.clientHeight - viewportInsetEnd - listTopOffset - 0.5
    let idx = bridge.findLastIndexAbove(visibleBottomInList)
    while (idx >= 0) {
      const bounds = bridge.getItemBounds(idx)
      if (bounds && bounds.end <= visibleTopInList) break
      const item = items[idx]
      if (item?.kind === "message") return item.m.id
      idx -= 1
    }
  }
  const viewport = root.getBoundingClientRect()
  const bottomLimit = viewport.bottom - viewportInsetEnd - 1
  const rowsEl = findMessageRowsContainer(root)
  if (rowsEl && rowsEl.children.length > 0) {
    const range = findIndexedRowRange(rowsEl.children)
    if (range) {
      let fallback: string | null = null
      const start = Math.min(range.lastIdx, findLastIndexedRowAbove(rowsEl.children, range.firstIdx, range.lastIdx, bottomLimit) + 2)
      for (let i = start; i >= range.firstIdx; i -= 1) {
        const wrapper = rowsEl.children[i] as HTMLElement
        const body = rowMessageBody(wrapper)
        const id = body?.dataset.msgId
        const bounds = id ? messageContentBounds(body) : null
        if (!id || !bounds) continue
        if (bounds.bottom > viewport.top + 1 && bounds.top < bottomLimit) return id
        if (!fallback && bounds.bottom > viewport.top && bounds.top < viewport.bottom) fallback = id
        if (bounds.bottom <= viewport.top) break
      }
      if (fallback) return fallback
    }
  }
  let lastVisible: string | null = null
  let fallback: string | null = null
  for (const body of root.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR)) {
    const id = body.dataset.msgId
    const bounds = id ? messageContentBounds(body) : null
    if (!id || !bounds) continue
    if (bounds.bottom > viewport.top + 1 && bounds.top < bottomLimit) lastVisible = id
    else if (bounds.bottom > viewport.top && bounds.top < viewport.bottom) fallback = id
  }
  return lastVisible ?? fallback
}

export function computeTargetScrollTop(
  root: HTMLDivElement,
  kind: "initial" | "message" | "present",
  targetId: string | null,
  align: "center" | "start" | "end",
  viewportInsetEnd: number,
  items?: FlatItem[],
  bridge?: VirtualizerScrollBridge,
  viewportInsetStart = 0,
): { top: number; targetEl: HTMLElement | null; estimated: boolean } | null {
  if (kind === "present" || kind === "initial" || align === "end") {
    return { top: Math.max(0, root.scrollHeight - root.clientHeight), targetEl: null, estimated: false }
  }
  if (!targetId || root.clientHeight <= 0) return null
  const centerOffset = (height: number) => {
    const usable = Math.max(1, root.clientHeight - viewportInsetStart - viewportInsetEnd)
    return viewportInsetStart > 0
      ? viewportInsetStart + Math.max(0, (usable - height) / 2)
      : (usable - height) / 2
  }
  const targetEl = queryMessageBodyById(root, targetId)
  if (targetEl) {
    const rect = targetEl.getBoundingClientRect()
    if (rect.height > 0) {
      const absTop = root.scrollTop + (rect.top - root.getBoundingClientRect().top)
      const top = align === "start" ? absTop - viewportInsetStart : absTop - centerOffset(rect.height)
      return { top: clampScrollTop(root, top), targetEl, estimated: false }
    }
  }
  if (bridge && items) {
    const idx = findMessageIndex(items, targetId)
    if (idx !== null) {
      const bounds = bridge.getItemBounds(idx)
      if (bounds && bounds.size > 0) {
        const absTop = bridge.getListTopOffset() + bounds.start
        const top = align === "start" ? absTop - viewportInsetStart : absTop - centerOffset(bounds.size)
        return { top: clampScrollTop(root, top), targetEl: null, estimated: true }
      }
    }
  }
  return null
}

export function computeTrackedMessageVisibility(
  root: HTMLDivElement | null,
  items: FlatItem[],
  trackedMessageId: string | null | undefined,
  viewportInsetEnd: number,
  visible: boolean,
  bridge?: VirtualizerScrollBridge,
  knownGeo?: Pick<ScrollGeometrySnapshot, "clientHeight" | "scrollTop"> | null,
): TrackedMessageVisibility {
  if (!root || !trackedMessageId || !visible) return "none"
  const clientHeight = knownGeo ? knownGeo.clientHeight : root.clientHeight
  if (clientHeight <= 0) return "none"
  const idx = findMessageIndex(items, trackedMessageId)
  if (idx === null) return "none"
  const visibleBottom = Math.max(1, clientHeight - viewportInsetEnd)
  if (bridge) {
    const bounds = bridge.getItemBounds(idx)
    if (bounds && bounds.size > 0) {
      const scrollTop = knownGeo ? knownGeo.scrollTop : root.scrollTop
      const listTopOffset = knownGeo
        ? Math.max(0, clientHeight - bridge.getTotalSize())
        : bridge.getListTopOffset()
      const item = items[idx]
      const padTop = item?.kind === "message" ? (item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX) : 0
      const padBottom = item?.kind === "message" ? (item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX) : 0
      const topInRoot = listTopOffset + bounds.start + padTop - scrollTop
      const bottomInRoot = Math.max(topInRoot + 1, listTopOffset + bounds.end - padBottom - scrollTop)
      if (bottomInRoot <= 0) return "above"
      if (topInRoot >= visibleBottom) return "below"
      return "visible"
    }
  }
  const body = queryMessageBodyById(root, trackedMessageId)
  if (!body) return "none"
  const viewport = root.getBoundingClientRect()
  const rect = body.getBoundingClientRect()
  if (rect.height <= 0 || viewport.height <= 0) return "none"
  if (rect.bottom <= viewport.top) return "above"
  if (rect.top >= viewport.bottom - viewportInsetEnd) return "below"
  return "visible"
}

export const subscribeDocumentVisibility = (onStoreChange: () => void) => {
  if (typeof document === "undefined") return () => {}
  document.addEventListener("visibilitychange", onStoreChange)
  return () => document.removeEventListener("visibilitychange", onStoreChange)
}
export const getDocumentVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden"
export const getServerDocumentVisible = () => true

export function captureAutomaticBridgeAnchor(
  items: FlatItem[],
  viewportInsetEnd: number,
  bridge: VirtualizerScrollBridge | undefined,
  lastGeometry: ScrollGeometrySnapshot | null,
): ReadingAnchor | null {
  if (!bridge || !lastGeometry || lastGeometry.clientHeight <= 0) return null
  const listTopOffset = Math.max(0, lastGeometry.clientHeight - bridge.getTotalSize())
  const contentOffset = lastGeometry.scrollTop - listTopOffset + 1
  const idx = bridge.findFirstMessageAtOrBelow(contentOffset)
  if (idx === null) return null
  const item = items[idx]
  const bounds = bridge.getItemBounds(idx)
  if (!item || item.kind !== "message" || !bounds) return null
  const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  const bottomLimit = lastGeometry.clientHeight - viewportInsetEnd - 1
  const topInViewport = listTopOffset + bounds.start + padTop - lastGeometry.scrollTop
  const bottomInViewport = listTopOffset + bounds.end - lastGeometry.scrollTop
  if (bottomInViewport <= 1 || topInViewport >= bottomLimit) return null
  return {
    anchorId: item.m.id,
    anchorKey: item.key,
    viewportOffset: topInViewport,
    firstMessageKey: firstMessageKeyOf(items),
  }
}

export function captureDetachAnchor(
  root: HTMLDivElement | null,
  props: Pick<ResolvedConversationScrollProps, "items" | "viewportInsetEnd" | "virtualizerBridge">,
  lastGeometry: ScrollGeometrySnapshot | null,
): ReadingAnchor | null {
  const liveGeometry = lastGeometry && root ? { ...lastGeometry, scrollTop: root.scrollTop } : lastGeometry
  return (
    captureAutomaticBridgeAnchor(props.items, props.viewportInsetEnd, props.virtualizerBridge, liveGeometry)
    ?? captureVisibleAnchor(root, props.items, props.viewportInsetEnd, props.virtualizerBridge)
  )
}

export function captureAutomaticBridgeBottomId(
  items: FlatItem[],
  viewportInsetEnd: number,
  bridge: VirtualizerScrollBridge | undefined,
  lastGeometry: ScrollGeometrySnapshot | null,
): string | null {
  if (!bridge || !lastGeometry || lastGeometry.clientHeight <= 0 || items.length === 0) return null
  const listTopOffset = Math.max(0, lastGeometry.clientHeight - bridge.getTotalSize())
  const visibleTopInList = lastGeometry.scrollTop - listTopOffset + 1
  const visibleBottomInList = lastGeometry.scrollTop + lastGeometry.clientHeight - viewportInsetEnd - listTopOffset - 0.5
  let idx = bridge.findLastIndexAbove(visibleBottomInList)
  while (idx >= 0) {
    const bounds = bridge.getItemBounds(idx)
    if (bounds && bounds.end <= visibleTopInList) break
    const item = items[idx]
    if (item?.kind === "message") return item.m.id
    idx -= 1
  }
  return null
}

export function tryDetachedPureTailAppendGeometry(params: {
  root: HTMLDivElement
  items: FlatItem[]
  anchor: ReadingAnchor | null
  bridge: VirtualizerScrollBridge | undefined
  lastGeometry: ScrollGeometrySnapshot | null
  lastSyncedLayout: SyncedLayoutSnapshot | null
  firstKey: string | null
  tailKey: string | undefined
  hadPrevFirst: string | null
  hadPrevTail: string | undefined
  leadingChanged: boolean
  tailPaddingEnd: number
  viewportInsetEnd: number
  hasMoreNewer: boolean
  scrollBookkeepingNeedsAnchor: boolean
  hasPendingJump: boolean
  hasPreviewAnchor: boolean
}): ScrollGeometrySnapshot | null {
  const {
    root,
    items,
    anchor,
    bridge,
    lastGeometry,
    lastSyncedLayout,
    firstKey,
    tailKey,
    hadPrevFirst,
    hadPrevTail,
    leadingChanged,
    tailPaddingEnd,
    viewportInsetEnd,
    hasMoreNewer,
    scrollBookkeepingNeedsAnchor,
    hasPendingJump,
    hasPreviewAnchor,
  } = params
  if (
    !bridge
    || !anchor
    || !lastGeometry
    || !lastSyncedLayout
    || lastSyncedLayout.mode !== "detached"
    || lastSyncedLayout.root !== root
    || scrollBookkeepingNeedsAnchor
    || hasPendingJump
    || hasPreviewAnchor
    || leadingChanged
    || lastSyncedLayout.tailPaddingEnd !== tailPaddingEnd
    || lastSyncedLayout.viewportInsetEnd !== viewportInsetEnd
    || lastSyncedLayout.hasMoreNewer !== hasMoreNewer
    || lastGeometry.tailPaddingEnd !== tailPaddingEnd
    || lastGeometry.clientHeight <= 0
    || lastGeometry.clientWidth <= 0
    || lastGeometry.scrollHeight <= lastGeometry.clientHeight + 1
  ) {
    return null
  }
  const prepended = firstKey !== null && hadPrevFirst !== null && firstKey !== hadPrevFirst
  const appended = tailKey !== undefined && hadPrevTail !== undefined && tailKey !== hadPrevTail
  if (prepended || !appended || firstKey !== lastSyncedLayout.firstKey) return null
  const totalSize = bridge.getTotalSize()
  if (totalSize < 0 || totalSize < lastSyncedLayout.totalSize) return null
  const anchorIdx = findMessageIndex(items, anchor.anchorId)
    ?? (anchor.anchorKey ? items.findIndex((item) => item.key === anchor.anchorKey) : -1)
  if (anchorIdx === null || anchorIdx < 0) return null
  const bounds = bridge.getItemBounds(anchorIdx)
  if (!bounds || bounds.size <= 0) return null
  const item = items[anchorIdx]
  const padTop = item?.kind === "message" ? (item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX) : 0
  const listTopOffset = Math.max(0, lastGeometry.clientHeight - totalSize)
  const predictedViewportOffset = listTopOffset + bounds.start + padTop - lastGeometry.scrollTop
  if (Math.abs(predictedViewportOffset - anchor.viewportOffset) > 0.5) return null
  const nextScrollHeight = Math.max(totalSize, lastGeometry.scrollHeight + (totalSize - lastSyncedLayout.totalSize))
  if (nextScrollHeight <= lastGeometry.clientHeight + 1) return null
  return { ...lastGeometry, scrollHeight: nextScrollHeight }
}

export function computeDragAnchorAdjustment(
  root: HTMLDivElement,
  props: { items: FlatItem[]; virtualizerBridge?: VirtualizerScrollBridge },
  anchor: ReadingAnchor,
  prevGeo: { clientHeight: number; clientWidth: number; scrollHeight: number; scrollTop: number },
  currentFirstKey: string | null,
  prefixChanged: boolean,
): DragAnchorAdjustment {
  if (prevGeo.clientHeight !== root.clientHeight || prevGeo.clientWidth !== root.clientWidth) {
    return { kind: "none" }
  }
  const shDelta = root.scrollHeight - prevGeo.scrollHeight
  const bounds = (prefixChanged || Math.abs(shDelta) > 0.5) ? resolveAnchorBounds(root, props, anchor) : null
  if (bounds && bounds.height > 0) {
    const rawDrift = (bounds.top - root.getBoundingClientRect().top) - anchor.viewportOffset
    const contentDrift = rawDrift + (root.scrollTop - prevGeo.scrollTop)
    const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight)
    const clampedByShrink = prevGeo.scrollTop > maxScroll && Math.abs(root.scrollTop - maxScroll) <= 1
    const delta = prefixChanged
      ? rawDrift
      : (clampedByShrink ? rawDrift : contentDrift)
    const canCompensate = prefixChanged
      ? Math.abs(delta) > 0.5
      : Math.abs(delta) > 0.5 && Math.abs(contentDrift) > 0.5 && contentDrift * shDelta > 0 && Math.abs(contentDrift) <= Math.abs(shDelta) + 2
    if (canCompensate) return { kind: "compensate", delta }
    return prefixChanged ? { kind: "update-first-key", firstKey: currentFirstKey } : { kind: "none" }
  }
  if (prefixChanged && props.virtualizerBridge && anchor.firstMessageKey) {
    const prefixDelta = estimatePrependPrefixDelta(props.items, anchor.firstMessageKey, props.virtualizerBridge)
    if (prefixDelta > 0) return { kind: "compensate", delta: prefixDelta }
    return { kind: "update-first-key", firstKey: currentFirstKey }
  }
  return { kind: "none" }
}

export function findLastVirtualIndexAbove(
  measurements: readonly { start: number; size: number }[],
  itemCount: number,
  contentOffset: number,
): number {
  const count = Math.min(itemCount, measurements.length)
  if (count === 0) return -1
  let lo = 0
  let hi = count - 1
  let candidate = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const item = measurements[mid]
    if (item && item.start < contentOffset) {
      candidate = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  while (candidate >= 0) {
    const item = measurements[candidate]
    if (item && item.size > 0 && item.start < contentOffset) return candidate
    candidate -= 1
  }
  return -1
}

export function findFirstVirtualMessageAtOrBelow(
  items: readonly FlatItem[],
  measurements: readonly { end: number }[],
  contentOffset: number,
): number | null {
  const count = Math.min(items.length, measurements.length)
  if (count === 0) return null
  let lo = 0
  let hi = count - 1
  let startIdx = count
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const item = measurements[mid]
    if (item && item.end > contentOffset) {
      startIdx = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  for (let i = startIdx; i < count; i += 1) {
    if (items[i]?.kind === "message") return i
  }
  for (let i = Math.min(startIdx - 1, count - 1); i >= 0; i -= 1) {
    if (items[i]?.kind === "message") return i
  }
  return null
}

export type VirtualizerBridgeProxy = VirtualizerScrollBridge & {
  attach: (live: VirtualizerScrollBridge | null) => void
}

export function createVirtualizerBridgeProxy(): VirtualizerBridgeProxy {
  let live: VirtualizerScrollBridge | null = null
  return {
    attach(next) { live = next },
    getTotalSize: () => live?.getTotalSize() ?? 0,
    getListTopOffset: () => live?.getListTopOffset() ?? 0,
    getItemBounds: (index) => live?.getItemBounds(index) ?? null,
    findLastIndexAbove: (contentOffset) => live?.findLastIndexAbove(contentOffset) ?? -1,
    findFirstMessageAtOrBelow: (contentOffset) => live?.findFirstMessageAtOrBelow(contentOffset) ?? null,
    estimatePrefixHeight: (items, count) => live?.estimatePrefixHeight(items, count) ?? 0,
    syncScrollOffset: (offset) => { live?.syncScrollOffset(offset) },
    setTransientPinKeys: (keys) => { live?.setTransientPinKeys(keys) },
    hasWarmObservedRect: () => live?.hasWarmObservedRect?.() ?? false,
    syncObservedRect: (width, height) => { live?.syncObservedRect?.(width, height) },
    getViewportHeight: () => live?.getViewportHeight?.() ?? null,
  }
}

export type ScrollBridgeControl = {
  writeFencedScrollTop: (top: number, behavior?: ScrollBehavior) => void
  getMode: () => ScrollState["mode"]
  getAnchorKey: () => string | null
  getAnchorId: () => string | null
  getJumpTargetKey: () => string | null
  notifyTotalSizeChanged: (options?: { defer?: boolean; totalSize?: number }) => void
  shouldAdjustScrollPositionOnItemSizeChange: (item: VirtualizerItemBounds, delta: number, scrollOffset?: number | null, isInitialEstimateResolution?: boolean) => boolean
  getPrependPinKey: (visible: boolean, currentFirstKey: string | null, nextItems?: readonly FlatItem[]) => string | null
  isInitialTailPending?: () => boolean
  onBeforeVirtualizerScroll?: () => void
}

export type ConversationScrollInput = {
  items: FlatItem[]
  messageRows?: object
  scopeKey?: string
  trackedMessageId?: string | null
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
  viewportInsetStart?: number
  viewportInsetEnd?: number
  onInitialPositionSettled?: (outcome: PositionOutcome) => void
  onUserTakeover?: () => void
  onReadingMessage?: (messageId: string) => void
  onReadingRange?: (topMessageId: string, bottomMessageId?: string) => void
  virtualizerBridge?: VirtualizerScrollBridge
}

export type ResolvedConversationScrollProps = ConversationScrollInput & {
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

export function createInitialUiSnapshot(committedEntry: object | null | undefined, committedScopeKey: string | undefined): UiSnapshot {
  return {
    committedEntry,
    committedScopeKey,
    positionOutcome: "pending",
    readReady: false,
    resumeValidated: true,
    olderPaginationPending: false,
    newerPaginationPending: false,
    stateRevision: 0,
    requestRevision: 0,
    mode: "following",
    pendingReadReady: false,
    positionedTarget: null,
    olderFillRetired: false,
  }
}

export function isCompositionInputEvent(event: Event): boolean {
  return event instanceof InputEvent
    && (event.isComposing || event.inputType === "insertCompositionText")
}

export function bindConversationDragListeners(params: {
  root: HTMLDivElement
  activePointers: Map<number, ActiveDrag>
  getTouch: () => ActiveDrag | null
  setTouch: (next: ActiveDrag | null) => void
  onUpward: () => void
  onDownward: () => void
  onDragEnd: (draggedDown: boolean) => void
  opts: AddEventListenerOptions
  passive: AddEventListenerOptions
}) {
  const { root, activePointers, getTouch, setTouch, onUpward, onDownward, onDragEnd, opts, passive } = params
  const applyDragMove = (drag: ActiveDrag | undefined | null, y: number) => {
    if (!drag || drag.interactive || drag.draggedUp || drag.draggedDown) return
    const dy = y - drag.startY
    if (Math.abs(dy) < TOUCH_DRAG_THRESHOLD_PX) return
    if (dy > 0) { drag.draggedUp = true; onUpward() } else { drag.draggedDown = true; onDownward() }
  }
  const onTouchStart = (ev: TouchEvent) => {
    setTouch({
      startY: ev.touches[0]?.clientY ?? 0,
      interactive: isInteractiveScrollTarget(ev.target),
      draggedUp: false,
      draggedDown: false,
    })
  }
  const onTouchMove = (ev: TouchEvent) => { if (ev.touches[0]) applyDragMove(getTouch(), ev.touches[0].clientY) }
  const onTouchEnd = (ev: TouchEvent) => {
    const prev = getTouch()
    if (ev.touches.length > 0) return
    setTouch(null)
    if (prev && (prev.draggedUp || prev.draggedDown)) onDragEnd(prev.draggedDown)
  }
  let attached = false
  const onMove = (ev: PointerEvent) => applyDragMove(activePointers.get(ev.pointerId), ev.clientY)
  const detach = () => {
    if (!attached) return
    attached = false
    root.ownerDocument.removeEventListener("pointermove", onMove)
    root.ownerDocument.removeEventListener("pointerup", onUp)
    root.ownerDocument.removeEventListener("pointercancel", onUp)
  }
  const onUp = (ev: PointerEvent) => {
    const entry = activePointers.get(ev.pointerId)
    if (!entry) return
    activePointers.delete(ev.pointerId)
    if (activePointers.size === 0) detach()
    if ((entry.draggedUp || entry.draggedDown) && activePointers.size === 0) onDragEnd(entry.draggedDown)
  }
  const onDown = (ev: PointerEvent) => {
    if (ev.pointerType !== "touch" && ev.pointerType !== "pen") return
    activePointers.set(ev.pointerId, {
      startY: ev.clientY, interactive: isInteractiveScrollTarget(ev.target), draggedUp: false, draggedDown: false,
    })
    if (!attached) {
      attached = true
      root.ownerDocument.addEventListener("pointermove", onMove, passive)
      root.ownerDocument.addEventListener("pointerup", onUp, opts)
      root.ownerDocument.addEventListener("pointercancel", onUp, opts)
    }
  }
  const onBlur = () => { setTouch(null); activePointers.clear(); detach() }
  root.addEventListener("touchstart", onTouchStart, passive)
  root.addEventListener("touchmove", onTouchMove, passive)
  root.addEventListener("touchend", onTouchEnd, passive)
  root.addEventListener("touchcancel", onTouchEnd, passive)
  root.addEventListener("pointerdown", onDown, opts)
  root.ownerDocument.defaultView?.addEventListener("blur", onBlur, opts)
}
