"use client"

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject, type WheelEvent } from "react"
import type { Msg } from "@/lib/community/models/message"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import {
  buildMessageTimeline,
  computeTimelineMaxTicks,
  sampleTimelineAnchors,
  type MessageTimelineModel,
  type TimelineAnchor,
} from "@/lib/community/messages/message-timeline"
import type { VirtualizerScrollBridge } from "./use-conversation-scroll-geometry"
import { useLatestRef } from "@/hooks/use-latest-ref"

const MIN_RAIL_WIDTH_PX = 512
const SCROLL_DEBOUNCE_MS = 120
const CLICK_HOLD_MS = 1100
const EMPTY_TIMELINE: MessageTimelineModel = { anchors: [], rootByMessageId: new Map() }

type PreviewUiState = {
  scopeKey: string
  hoveredId: string | null
  focusedId: string | null
  showPreview: boolean
  topPx: number
}

const emptyUi = (scopeKey: string): PreviewUiState => ({
  scopeKey,
  hoveredId: null,
  focusedId: null,
  showPreview: false,
  topPx: 0,
})

export type MessageTimelineState = {
  containerRef: (node: HTMLDivElement | null) => void
  reserveSlot: boolean
  visible: boolean
  anchors: TimelineAnchor[]
  activeId: string | null
  highlightedId: string | null
  focusedId: string | null
  previewAnchor: TimelineAnchor | null
  previewTopPx: number
  engaged: boolean
  onHoverAnchor: (id: string, el: HTMLButtonElement) => void
  onFocusAnchor: (id: string, el: HTMLButtonElement, focusVisible: boolean) => void
  onLeaveRail: () => void
  onBlurRail: (stillInside: boolean) => void
  onDismissPreview: () => void
  onSelectAnchor: (anchor: TimelineAnchor) => void
  onWheelRail: (event: WheelEvent<HTMLDivElement>) => void
}

function findActiveAnchor(
  root: HTMLDivElement,
  items: readonly FlatItem[],
  bridge: VirtualizerScrollBridge | undefined,
  capsuleHeight: number,
  rootByMessageId: ReadonlyMap<string, string>,
  anchorIds: ReadonlySet<string>,
  anchors: readonly TimelineAnchor[],
): string | null {
  if (anchors.length === 0) return null
  if (!bridge || items.length === 0 || root.clientHeight <= 0) return anchors[anchors.length - 1]!.id

  const topOffset = root.scrollTop - bridge.getListTopOffset()
  const visibleHeight = Math.max(0, root.clientHeight - capsuleHeight)
  const firstIdx = bridge.findFirstMessageAtOrBelow(topOffset) ?? 0
  const lastIdx = Math.min(items.length - 1, Math.max(firstIdx, bridge.findLastIndexAbove(topOffset + visibleHeight)))

  const rootAt = (idx: number) => {
    const item = items[idx]
    if (item?.kind !== "message") return null
    const rootId = rootByMessageId.get(item.m.id)
    return rootId && anchorIds.has(rootId) ? rootId : null
  }

  if (root.scrollHeight - root.clientHeight - root.scrollTop <= 24) {
    for (let i = lastIdx; i >= firstIdx; i -= 1) {
      const hit = rootAt(i)
      if (hit) return hit
    }
    return anchors[anchors.length - 1]!.id
  }

  const focalIdx = Math.max(firstIdx, Math.min(lastIdx, bridge.findFirstMessageAtOrBelow(topOffset + visibleHeight * 0.3) ?? firstIdx))
  for (let i = focalIdx; i >= firstIdx; i -= 1) { const hit = rootAt(i); if (hit) return hit }
  for (let i = focalIdx + 1; i <= lastIdx; i += 1) { const hit = rootAt(i); if (hit) return hit }

  let lo = 0
  let hi = anchors.length - 1
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (anchors[mid]!.orderIndex <= focalIdx) { best = mid; lo = mid + 1 } else { hi = mid - 1 }
  }
  return anchors[best]!.id
}

export function useMessageTimeline({
  messages, items, viewerUserId, resolveUserName, scrollRef, virtualizerBridge, capsuleHeight, scopeKey, enabled, ready = true, defaultWide = true, onJump,
}: {
  messages: readonly Msg[]
  items: readonly FlatItem[]
  viewerUserId?: string
  resolveUserName?: (userId: string) => string
  scrollRef: RefObject<HTMLDivElement | null>
  virtualizerBridge?: VirtualizerScrollBridge
  capsuleHeight: number
  scopeKey: string
  enabled: boolean
  ready?: boolean
  defaultWide?: boolean
  onJump: (id: string, seq?: number) => void
}): MessageTimelineState {
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null)
  const containerRef = useCallback((node: HTMLDivElement | null) => setContainerEl(node), [])
  const [size, setSize] = useState({ width: 0, height: 0 })

  useEffect(() => {
    if (!enabled || !containerEl) return
    const update = (width: number, height: number) => setSize((prev) => (
      (prev.width >= MIN_RAIL_WIDTH_PX) === (width >= MIN_RAIL_WIDTH_PX)
      && computeTimelineMaxTicks(prev.height) === computeTimelineMaxTicks(height)
      && Math.abs(prev.height - height) < 12
        ? prev
        : { width, height }
    ))
    if (typeof ResizeObserver === "undefined") {
      update(containerEl.clientWidth, containerEl.clientHeight)
      return
    }
    let rafId: number | null = null
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (!rect) return
      const { width, height } = rect
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        update(width, height)
      })
    })
    ro.observe(containerEl)
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      ro.disconnect()
    }
  }, [containerEl, enabled])

  const measured = size.width > 0
  const reserveSlot = enabled && (measured ? size.width >= MIN_RAIL_WIDTH_PX : defaultWide)
  const railEligible = enabled && ready && size.width >= MIN_RAIL_WIDTH_PX
  const timeline = useMemo(
    () => (railEligible ? buildMessageTimeline(messages, { viewerUserId, resolveUserName }) : EMPTY_TIMELINE),
    [messages, railEligible, resolveUserName, viewerUserId],
  )
  const anchorIds = useMemo(() => new Set(timeline.anchors.map((a) => a.id)), [timeline.anchors])
  const visible = railEligible && timeline.anchors.length > 0

  const [ui, setUi] = useState<PreviewUiState>(() => emptyUi(scopeKey))
  const scopedUi = ui.scopeKey === scopeKey ? ui : emptyUi(scopeKey)
  const [active, setActive] = useState({ scopeKey, id: null as string | null })
  const heldRef = useRef<{ id: string; until: number } | null>(null)
  const holdTimerRef = useRef<number | null>(null)
  const syncCtx = useLatestRef({ items, virtualizerBridge, capsuleHeight, rootByMessageId: timeline.rootByMessageId, anchorIds, anchors: timeline.anchors, scopeKey })

  const clearHold = useCallback(() => {
    heldRef.current = null
    if (holdTimerRef.current !== null) { window.clearTimeout(holdTimerRef.current); holdTimerRef.current = null }
  }, [])

  const syncActive = useCallback(() => {
    const ctx = syncCtx.current
    const root = scrollRef.current
    if (!root || ctx.anchors.length === 0) return
    const held = heldRef.current
    const nextId = held && Date.now() < held.until && ctx.anchorIds.has(held.id)
      ? held.id
      : findActiveAnchor(root, ctx.items, ctx.virtualizerBridge, ctx.capsuleHeight, ctx.rootByMessageId, ctx.anchorIds, ctx.anchors)
    setActive((prev) => (prev.scopeKey === ctx.scopeKey && prev.id === nextId ? prev : { scopeKey: ctx.scopeKey, id: nextId }))
  }, [scrollRef, syncCtx])

  useEffect(() => clearHold, [clearHold, scopeKey])

  useEffect(() => {
    if (!visible) return
    const root = scrollRef.current
    if (!root) return
    let timerId: number | null = window.setTimeout(() => { timerId = null; syncActive() }, SCROLL_DEBOUNCE_MS)
    const onScroll = () => {
      if (timerId !== null) window.clearTimeout(timerId)
      timerId = window.setTimeout(() => { timerId = null; syncActive() }, SCROLL_DEBOUNCE_MS)
    }
    root.addEventListener("scroll", onScroll, { passive: true })
    root.addEventListener("wheel", clearHold, { passive: true })
    root.addEventListener("pointerdown", clearHold, { passive: true })
    return () => {
      if (timerId !== null) window.clearTimeout(timerId)
      root.removeEventListener("scroll", onScroll)
      root.removeEventListener("wheel", clearHold)
      root.removeEventListener("pointerdown", clearHold)
    }
  }, [clearHold, scrollRef, syncActive, visible, scopeKey, timeline.anchors.length])

  const activeId = active.scopeKey === scopeKey && active.id && anchorIds.has(active.id)
    ? active.id
    : timeline.anchors.at(-1)?.id ?? null

  const anchors = useMemo(
    () => sampleTimelineAnchors(timeline.anchors, size.height, activeId, scopedUi.hoveredId ?? scopedUi.focusedId),
    [activeId, scopedUi.focusedId, scopedUi.hoveredId, size.height, timeline.anchors],
  )

  const measureMidY = useCallback((btn: HTMLButtonElement) => {
    const rail = btn.closest<HTMLElement>('[data-slot="message-timeline-rail"]')
    if (!rail) return 0
    const railRect = rail.getBoundingClientRect()
    const btnRect = btn.getBoundingClientRect()
    const min = 96
    return Math.max(min, Math.min(Math.max(min, railRect.height - capsuleHeight - 96), btnRect.top - railRect.top + btnRect.height / 2))
  }, [capsuleHeight])

  const onHoverAnchor = useCallback((id: string, el: HTMLButtonElement) => {
    setUi({ scopeKey, hoveredId: id, focusedId: null, showPreview: true, topPx: measureMidY(el) })
  }, [measureMidY, scopeKey])

  const onFocusAnchor = useCallback((id: string, el: HTMLButtonElement, focusVisible: boolean) => {
    if (!focusVisible) return
    setUi({ scopeKey, hoveredId: null, focusedId: id, showPreview: true, topPx: measureMidY(el) })
  }, [measureMidY, scopeKey])

  const onLeaveRail = useCallback(() => {
    setUi((prev) => (prev.scopeKey !== scopeKey ? emptyUi(scopeKey) : { ...prev, hoveredId: null, showPreview: false }))
  }, [scopeKey])

  const onBlurRail = useCallback((stillInside: boolean) => {
    if (stillInside) return
    setUi((prev) => (prev.scopeKey !== scopeKey ? emptyUi(scopeKey) : { ...prev, focusedId: null, showPreview: Boolean(prev.hoveredId) }))
  }, [scopeKey])

  const onDismissPreview = useCallback(() => {
    setUi((prev) => ({ ...(prev.scopeKey === scopeKey ? prev : emptyUi(scopeKey)), hoveredId: null, showPreview: false }))
  }, [scopeKey])

  const onSelectAnchor = useCallback((anchor: TimelineAnchor) => {
    clearHold()
    heldRef.current = { id: anchor.id, until: Date.now() + CLICK_HOLD_MS }
    setActive({ scopeKey, id: anchor.id })
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null
      if (heldRef.current?.id === anchor.id) heldRef.current = null
      syncActive()
    }, CLICK_HOLD_MS)
    onJump(anchor.id, anchor.seq)
  }, [clearHold, onJump, scopeKey, syncActive])

  const onWheelRail = useCallback((event: WheelEvent<HTMLDivElement>) => {
    const scroller = scrollRef.current
    if (!scroller || event.deltaY === 0) return
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1
    scroller.scrollTop += event.deltaY * scale
  }, [scrollRef])

  const previewId = scopedUi.showPreview ? (scopedUi.hoveredId ?? scopedUi.focusedId) : null
  const previewAnchor = useMemo(() => (previewId ? anchors.find((a) => a.id === previewId) ?? null : null), [anchors, previewId])

  return {
    containerRef, reserveSlot, visible, anchors, activeId,
    highlightedId: scopedUi.hoveredId ?? scopedUi.focusedId ?? activeId,
    focusedId: scopedUi.focusedId,
    previewAnchor,
    previewTopPx: scopedUi.topPx,
    engaged: Boolean(scopedUi.hoveredId || scopedUi.focusedId),
    onHoverAnchor, onFocusAnchor, onLeaveRail, onBlurRail, onDismissPreview, onSelectAnchor, onWheelRail,
  }
}
