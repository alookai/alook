import type { FlatItem } from "@/lib/community/messages/message-list-items"
import {
  MESSAGE_ID_SELECTOR,
  MESSAGE_ROW_INDEX_SELECTOR,
  rowMessageBody,
} from "@/lib/community/navigation/conversation-dom-contract"
import type { ReadingAnchor } from "./use-conversation-scroll-geometry"

type PreviewResize = { preview: HTMLElement; previousHeight: number; delta: number }
const pending = new WeakMap<HTMLElement, Map<number, PreviewResize>>()

export function trackPreviewResize(container: HTMLElement, preview: HTMLElement, previousHeight: number, height: number) {
  const row = preview.closest<HTMLElement>(MESSAGE_ROW_INDEX_SELECTOR)
  if (!row || !container.contains(row)) return
  const index = Number(row.dataset.index)
  if (!Number.isInteger(index)) return
  const changes = pending.get(container) ?? new Map<number, PreviewResize>()
  const change = { preview, previousHeight, delta: height - previousHeight }
  changes.set(index, change)
  pending.set(container, changes)
  return () => {
    if (changes.get(index) === change) changes.delete(index)
  }
}

export function takePreviewResize(container: HTMLElement, index: number | undefined, delta: number) {
  const changes = pending.get(container)
  if (!changes || index === undefined) return
  const change = changes.get(index)
  changes.delete(index)
  if (change && Math.abs(delta - change.delta) < 1) return change
}

function hasVisibleText(message: HTMLElement, top: number, bottom: number, before?: HTMLElement) {
  const body = message.querySelector("[data-community-message-body]")
  if (!body) return false
  const walker = message.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  const range = message.ownerDocument.createRange()
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (before && !(text.compareDocumentPosition(before) & Node.DOCUMENT_POSITION_FOLLOWING)) break
    if (!text.textContent?.trim() || text.parentElement?.closest("button, [aria-hidden=true], [data-html-preview]")) continue
    range.selectNodeContents(text)
    const bounds = range.getBoundingClientRect()
    if (bounds.top >= bottom) break
    if (bounds.height > 0 && bounds.bottom > top) return true
  }
  return false
}

export function capturePreviewReadingAnchor(
  root: HTMLElement,
  items: FlatItem[],
  inset: number,
  anchor: ReadingAnchor,
  { preview, previousHeight }: PreviewResize,
): ReadingAnchor | null {
  const message = preview.closest<HTMLElement>(MESSAGE_ID_SELECTOR)
  if (!message || message.dataset.msgId !== anchor.anchorId || !root.contains(message)) return null
  if (preview.contains(root.ownerDocument.activeElement)) return null
  const viewport = root.getBoundingClientRect()
  const bottom = viewport.bottom - inset
  const top = preview.getBoundingClientRect().top
  if (top + previousHeight <= viewport.top || top + previousHeight >= bottom) return null
  if (top > viewport.top && hasVisibleText(message, viewport.top, top, preview)) return null

  const row = message.closest<HTMLElement>(MESSAGE_ROW_INDEX_SELECTOR)
  for (let node = row?.nextElementSibling; node instanceof HTMLElement; node = node.nextElementSibling) {
    const next = rowMessageBody(node)
    if (!next) continue
    const item = items[Number(node.dataset.index)]
    if (item?.kind !== "message" || item.m.id !== next.dataset.msgId) return null
    const position = next.getBoundingClientRect()
    if (position.top >= bottom || !hasVisibleText(next, viewport.top, bottom)) return null
    return { anchorId: item.m.id, anchorKey: item.key, viewportOffset: position.top - viewport.top, firstMessageKey: anchor.firstMessageKey }
  }
  return null
}
