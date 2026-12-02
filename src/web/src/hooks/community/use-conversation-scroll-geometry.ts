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
import type { MessagePositionState } from "@/lib/community/message-position"

export type PositionOutcome = "pending" | "success" | "user-cancelled" | "cancelled" | "empty" | "error"
export type NewDividerVisibility = "pending" | "above" | "visible" | "below" | "missing"
export type ScrollIndicatorState = { belowCount: number; newDividerVisibility: NewDividerVisibility; readingTail: boolean }
export type ScrollIndicatorStore = ReturnType<typeof createStore<ScrollIndicatorState>>
export type ReadingAnchor = { anchorId: string; anchorKey: string | null; viewportOffset: number; firstMessageKey: string | null }
export type ReconcileTrigger = "layout-append" | "layout-prepend" | "viewport-resize" | "footer-resize" | "content-resize" | "keyboard-settle" | "resume" | "jump"

export type ScrollState =
  | { mode: "following"; tailOffsetPx: number }
  | { mode: "detached"; reason: "user" | "new-boundary" | "target"; anchor: ReadingAnchor | null }
  | { mode: "jumping"; kind: "initial" | "present" | "message" | "new"; targetId: string | null; align: "center" | "start" | "end"; behavior: ScrollBehavior; notifyTarget: boolean; deadlineAt?: number }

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
  return Math.max(0, Math.min(value, Math.max(0, root.scrollHeight - root.clientHeight)))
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
  if (!root || root.clientHeight <= 0 || items.length === 0 || distanceFromEnd(root) <= CONVERSATION_TAIL_SPACE_PX) return 0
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

export function captureVisibleAnchor(root: HTMLDivElement | null, items: FlatItem[], viewportInsetEnd: number): ReadingAnchor | null {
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
  const rowsEl = findMessageRowsContainer(root)
  if (rowsEl && rowsEl.children.length > 0) {
    const range = findIndexedRowRange(rowsEl.children)
    if (!range) return null
    let fallback: ReadingAnchor | null = null
    for (let i = Math.max(range.firstIdx, findFirstIndexedRowBelow(rowsEl.children, range.firstIdx, range.lastIdx, viewport.top) - 2); i <= range.lastIdx; i++) {
      const wrapper = rowsEl.children[i] as HTMLElement
      const body = rowMessageBody(wrapper)
      const id = body?.dataset.msgId
      const bounds = id ? messageContentBounds(body) : null
      if (!id || !bounds) continue
      const entry = makeEntry(id, bounds.top, Number(wrapper.dataset.index))
      if (bounds.bottom > viewport.top + 1 && bounds.top < bottomLimit) return entry
      if (!fallback && bounds.bottom > viewport.top) fallback = entry
      if (bounds.top >= bottomLimit) break
    }
    return fallback
  }
  let fallback: ReadingAnchor | null = null
  for (const body of root.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR)) {
    const id = body.dataset.msgId
    const bounds = id ? messageContentBounds(body) : null
    if (!id || !bounds) continue
    const entry = makeEntry(id, bounds.top)
    if (bounds.bottom > viewport.top + 1 && bounds.top < bottomLimit) return entry
    if (!fallback && bounds.bottom > viewport.top) fallback = entry
  }
  return fallback
}

export function computeTargetScrollTop(
  root: HTMLDivElement,
  kind: "initial" | "message" | "new" | "present",
  targetId: string | null,
  align: "center" | "start" | "end",
  viewportInsetEnd: number,
): { top: number; targetEl: HTMLElement | null } | null {
  if (kind === "present" || kind === "initial" || align === "end") return { top: Math.max(0, root.scrollHeight - root.clientHeight), targetEl: null }
  if (!targetId) return null
  const body = queryMessageBodyById(root, targetId)
  const targetEl = kind === "new" ? (queryNewDivider(root, targetId) ?? body) : body
  if (!targetEl || root.clientHeight <= 0) return null
  const rect = targetEl.getBoundingClientRect()
  if (rect.height <= 0) return null
  const absTop = root.scrollTop + (rect.top - root.getBoundingClientRect().top)
  if (align === "start") return { top: clampScrollTop(root, absTop), targetEl }
  const usable = Math.max(1, root.clientHeight - viewportInsetEnd)
  return { top: clampScrollTop(root, absTop - (usable - rect.height) / 2), targetEl }
}

export function computeNewDividerVisibility(
  root: HTMLDivElement | null,
  ctx: { items: FlatItem[]; newDividerBefore?: string; newDividerSeq?: number; visible: boolean; dataState: MessagePositionState; viewportInsetEnd: number },
): NewDividerVisibility {
  const id = ctx.newDividerBefore
  if (!root || !id || !ctx.visible || ctx.dataState === "pending" || ctx.dataState === "error" || root.clientHeight <= 0 || root.clientWidth <= 0) return "pending"
  const viewport = root.getBoundingClientRect()
  const divider = queryNewDivider(root, id)
  if (divider) {
    const rect = divider.getBoundingClientRect()
    if (rect.height <= 0 || rect.width <= 0 || viewport.height <= 0 || viewport.width <= 0) return "pending"
    if (rect.bottom <= viewport.top) return "above"
    if (rect.top >= viewport.bottom - ctx.viewportInsetEnd) return "below"
    return rect.right > viewport.left && rect.left < viewport.right ? "visible" : "pending"
  }
  if (findMountScrollTargetIndex(ctx.items, id) !== null) {
    const rect = queryMessageBodyById(root, id)?.getBoundingClientRect()
    if (!rect) return "pending"
    if (rect.bottom <= viewport.top) return "above"
    if (rect.top >= viewport.bottom - ctx.viewportInsetEnd) return "below"
    return "visible"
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
    if (minSeq <= maxSeq) return ctx.newDividerSeq < minSeq ? "above" : ctx.newDividerSeq > maxSeq ? "below" : "pending"
  }
  return "pending"
}

export const subscribeDocumentVisibility = (onStoreChange: () => void) => {
  if (typeof document === "undefined") return () => {}
  document.addEventListener("visibilitychange", onStoreChange)
  return () => document.removeEventListener("visibilitychange", onStoreChange)
}
export const getDocumentVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden"
export const getServerDocumentVisible = () => true
