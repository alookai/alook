"use client"

import { startTransition, useCallback, useEffect, useMemo, useRef, useState, type RefObject, type WheelEvent } from "react"
import type { Msg } from "@/lib/community/models/message"
import type { BotTask } from "@/lib/community/models/bot-task"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import {
  buildMessageTimeline,
  computeTimelineMaxTicks,
  computeTimelinePreviewMaxHeight,
  resolveSampledActiveAnchorId,
  sampleTimelineAnchors,
  selectTimelineTailReplies,
  type MessageTimelineModel,
  type TimelineAnchor,
  type TimelinePreviewLayout,
} from "@/lib/community/messages/message-timeline"
import type { VirtualizerScrollBridge } from "./use-conversation-scroll-geometry"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"

const MIN_RAIL_WIDTH_PX = 512
const SCROLL_DEBOUNCE_MS = 120
const CLICK_HOLD_MS = 1100
const PREVIEW_CLOSE_DELAY_MS = 200
const TICK_PITCH_PX = 11
const EMPTY_ITEMS: readonly FlatItem[] = []
const EMPTY_TIMELINE: MessageTimelineModel = { anchors: [], rootByMessageId: new Map(), indexById: new Map() }
const EMPTY_PREVIEW = { scopeKey: "", id: null as string | null, kind: null as "hover" | "focus" | null }
export type TimelinePreviewAction =
  | { id: string; kind: "hover" | "focus" }
  | "enter-card"
  | "leave-card"
  | "leave"
  | "blur"
  | "dismiss"
export type TimelineJumpSource = "timeline_rail" | "timeline_preview" | "timeline_preview_reply"

export type MessageTimelineState = {
  containerRef: (node: HTMLDivElement | null) => void
  reserveSlot: boolean
  visible: boolean
  anchors: TimelineAnchor[]
  activeId: string | null
  highlightedId: string | null
  focusedId: string | null
  previewAnchor: TimelineAnchor | null
  previewLayout: TimelinePreviewLayout | null
  previewTopPx: number
  engaged: boolean
  onPreview: (action: TimelinePreviewAction) => void
  onSelectAnchor: (anchor: TimelineAnchor, source?: TimelineJumpSource, targetMessage?: Msg) => void
  onWheelRail: (event: WheelEvent<HTMLDivElement>) => void
}

function findActiveAnchor(
  root: HTMLDivElement,
  items: readonly FlatItem[],
  bridge: VirtualizerScrollBridge | undefined,
  capsuleHeight: number,
  model: MessageTimelineModel,
  anchorIds: ReadonlySet<string>,
): string | null {
  const { anchors, rootByMessageId, indexById } = model
  if (anchors.length === 0) return null
  if (!bridge || items.length === 0 || root.clientHeight <= 0) return anchors.at(-1)!.id

  const topOffset = root.scrollTop - bridge.getListTopOffset()
  const visibleHeight = Math.max(0, root.clientHeight - capsuleHeight)
  const firstIdx = bridge.findFirstMessageAtOrBelow(topOffset) ?? 0
  const lastIdx = Math.min(items.length - 1, Math.max(firstIdx, bridge.findLastIndexAbove(topOffset + visibleHeight)))
  const rootAt = (idx: number) => {
    const item = items[idx]
    const rootId = item?.kind === "message" ? rootByMessageId.get(item.m.id) : undefined
    return rootId && anchorIds.has(rootId) ? rootId : null
  }

  if (root.scrollHeight - root.clientHeight - root.scrollTop <= 24) {
    for (let i = lastIdx; i >= firstIdx; i -= 1) { const hit = rootAt(i); if (hit) return hit }
    return anchors.at(-1)!.id
  }

  const focalIdx = Math.max(firstIdx, Math.min(lastIdx, bridge.findFirstMessageAtOrBelow(topOffset + visibleHeight * 0.3) ?? firstIdx))
  for (let i = focalIdx; i >= firstIdx; i -= 1) { const hit = rootAt(i); if (hit) return hit }
  for (let i = focalIdx + 1; i <= lastIdx; i += 1) { const hit = rootAt(i); if (hit) return hit }

  let msgIdx: number | null = null
  for (let i = focalIdx; i >= 0 && msgIdx === null; i -= 1) {
    const item = items[i]
    if (item?.kind === "message") msgIdx = indexById.get(item.m.id) ?? -1
  }
  for (let i = focalIdx + 1; i < items.length && msgIdx === null; i += 1) {
    const item = items[i]
    if (item?.kind === "message") msgIdx = indexById.get(item.m.id) ?? -1
  }
  if (msgIdx === null) return anchors[0]!.id
  let lo = 0
  let hi = anchors.length - 1
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (anchors[mid]!.orderIndex <= msgIdx) { best = mid; lo = mid + 1 } else { hi = mid - 1 }
  }
  return anchors[best]!.id
}

export function useMessageTimeline({
  messages, items, itemsRef, viewerUserId, resolveUserName, botTasksByMessageId, scrollRef, containerRef: externalContainerRef, virtualizerBridge, capsuleHeight, scopeKey, enabled, ready = true, defaultWide = true, onJump,
}: {
  messages: readonly Msg[]; items?: readonly FlatItem[]; itemsRef?: RefObject<readonly FlatItem[]>; viewerUserId?: string; resolveUserName?: (userId: string) => string
  botTasksByMessageId?: ReadonlyMap<string, BotTask>
  scrollRef: RefObject<HTMLDivElement | null>; containerRef?: RefObject<HTMLDivElement | null>; virtualizerBridge?: VirtualizerScrollBridge
  capsuleHeight: number; scopeKey: string; enabled: boolean; ready?: boolean; defaultWide?: boolean
  onJump: (id: string, seq?: number) => void
}): MessageTimelineState {
  const internalContainerRef = useRef<HTMLDivElement | null>(null)
  const containerRef = useCallback((node: HTMLDivElement | null) => {
    internalContainerRef.current = node
  }, [])
  const [size, setSize] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const el = externalContainerRef?.current ?? internalContainerRef.current
    if (!enabled || !el) return
    const update = (width: number, height: number) => {
      startTransition(() => {
        setSize((prev) => (
          (prev.width >= MIN_RAIL_WIDTH_PX) === (width >= MIN_RAIL_WIDTH_PX)
          && computeTimelineMaxTicks(prev.height) === computeTimelineMaxTicks(height)
          && Math.abs(prev.height - height) < 12 ? prev : { width, height }
        ))
      })
    }
    if (typeof ResizeObserver === "undefined") { update(el.clientWidth, el.clientHeight); return }
    const ro = new ResizeObserver((entries) => { const r = entries[0]?.contentRect; if (r) update(r.width, r.height) })
    ro.observe(el)
    return () => {
      ro.disconnect()
      setSize((prev) => (prev.width === 0 && prev.height === 0 ? prev : { width: 0, height: 0 }))
    }
  }, [enabled, externalContainerRef])

  const reserveSlot = enabled && (size.width > 0 ? size.width >= MIN_RAIL_WIDTH_PX : defaultWide)
  const railEligible = enabled && ready && size.width >= MIN_RAIL_WIDTH_PX
  const timeline = useMemo(
    () => (railEligible ? buildMessageTimeline(messages, { viewerUserId, resolveUserName, botTasksByMessageId }) : EMPTY_TIMELINE),
    [botTasksByMessageId, messages, railEligible, resolveUserName, viewerUserId],
  )
  const anchorIds = useMemo(() => new Set(timeline.anchors.map((a) => a.id)), [timeline.anchors])
  const visible = railEligible && timeline.anchors.length > 0

  const [preview, setPreview] = useState(EMPTY_PREVIEW)
  const scoped = preview.scopeKey === scopeKey ? preview : EMPTY_PREVIEW
  const [active, setActive] = useState({ scopeKey, id: null as string | null })
  const heldIdRef = useRef<string | null>(null)
  const holdTimerRef = useRef<number | null>(null)
  const previewCloseTimerRef = useRef<number | null>(null)
  const syncCtx = useLatestRef({ items, itemsRef, virtualizerBridge, capsuleHeight, scopeKey, anchorIds, timeline })

  const clearPreviewCloseTimer = useCallback(() => {
    if (previewCloseTimerRef.current !== null) {
      window.clearTimeout(previewCloseTimerRef.current)
      previewCloseTimerRef.current = null
    }
  }, [])

  useEffect(() => clearPreviewCloseTimer, [clearPreviewCloseTimer, scopeKey])

  const clearHold = useCallback(() => {
    heldIdRef.current = null
    if (holdTimerRef.current !== null) { window.clearTimeout(holdTimerRef.current); holdTimerRef.current = null }
  }, [])

  const syncActive = useCallback(() => {
    const ctx = syncCtx.current
    const root = scrollRef.current
    if (!root || ctx.timeline.anchors.length === 0) return
    const currentItems = ctx.itemsRef?.current ?? ctx.items ?? EMPTY_ITEMS
    const nextId = heldIdRef.current && ctx.anchorIds.has(heldIdRef.current)
      ? heldIdRef.current
      : findActiveAnchor(root, currentItems, ctx.virtualizerBridge, ctx.capsuleHeight, ctx.timeline, ctx.anchorIds)
    setActive((prev) => (prev.scopeKey === ctx.scopeKey && prev.id === nextId ? prev : { scopeKey: ctx.scopeKey, id: nextId }))
  }, [scrollRef, syncCtx])

  useEffect(() => {
    clearHold()
    const root = visible ? scrollRef.current : null
    if (!root) return clearHold
    const ac = new AbortController()
    const listenerOpts = { passive: true, signal: ac.signal }
    let timerId: number | null = window.setTimeout(() => { timerId = null; syncActive() }, SCROLL_DEBOUNCE_MS)
    const onScroll = () => {
      if (timerId !== null) window.clearTimeout(timerId)
      timerId = window.setTimeout(() => { timerId = null; syncActive() }, SCROLL_DEBOUNCE_MS)
    }
    root.addEventListener("scroll", onScroll, listenerOpts)
    root.addEventListener("wheel", clearHold, listenerOpts)
    root.addEventListener("pointerdown", clearHold, listenerOpts)
    return () => { clearHold(); if (timerId !== null) window.clearTimeout(timerId); ac.abort() }
  }, [clearHold, scrollRef, syncActive, visible, scopeKey, timeline.anchors.length])

  const anchors = useMemo(() => sampleTimelineAnchors(timeline.anchors, size.height), [size.height, timeline.anchors])
  const rawActiveId = active.scopeKey === scopeKey && active.id && anchorIds.has(active.id) ? active.id : timeline.anchors.at(-1)?.id ?? null
  const activeId = useMemo(
    () => resolveSampledActiveAnchorId(timeline.anchors, anchors, rawActiveId),
    [anchors, rawActiveId, timeline.anchors],
  )

  const onPreview = useCallback((action: TimelinePreviewAction) => {
    if (action === "dismiss") {
      clearPreviewCloseTimer()
      setPreview(EMPTY_PREVIEW)
    } else if (action === "enter-card") {
      clearPreviewCloseTimer()
    } else if (action === "leave" || action === "leave-card") {
      clearPreviewCloseTimer()
      previewCloseTimerRef.current = window.setTimeout(() => {
        previewCloseTimerRef.current = null
        setPreview((p) => (p.scopeKey === scopeKey && p.kind === "hover" ? EMPTY_PREVIEW : p))
      }, PREVIEW_CLOSE_DELAY_MS)
    } else if (action === "blur") {
      clearPreviewCloseTimer()
      setPreview((p) => (p.scopeKey === scopeKey && p.kind === "focus" ? EMPTY_PREVIEW : p))
    } else {
      clearPreviewCloseTimer()
      setPreview({ scopeKey, id: action.id, kind: action.kind })
    }
  }, [clearPreviewCloseTimer, scopeKey])

  const onSelectAnchor = useCallback(
    (anchor: TimelineAnchor, source: TimelineJumpSource = "timeline_rail", targetMessage?: Msg) => {
      clearHold()
      clearPreviewCloseTimer()
      setPreview(EMPTY_PREVIEW)
      heldIdRef.current = anchor.id
      setActive({ scopeKey, id: anchor.id })
      holdTimerRef.current = window.setTimeout(() => {
        holdTimerRef.current = null
        if (heldIdRef.current === anchor.id) heldIdRef.current = null
        syncActive()
      }, CLICK_HOLD_MS)
      trackAnalyticsEvent({
        kind: "interaction",
        name: "timeline.jump",
        surface: source,
        target: targetMessage ? "reply" : (anchor.botTask ? anchor.botTask.status : "message"),
      })
      onJump(
        targetMessage ? targetMessage.id : anchor.id,
        targetMessage ? targetMessage.seq : anchor.rootMessage?.seq,
      )
    },
    [clearHold, clearPreviewCloseTimer, onJump, scopeKey, syncActive],
  )

  const onWheelRail = useCallback((event: WheelEvent<HTMLDivElement>) => {
    const scroller = scrollRef.current
    if (scroller && event.deltaY !== 0) {
      scroller.scrollTop += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1)
    }
  }, [scrollRef])

  const previewIdx = scoped.id ? anchors.findIndex((a) => a.id === scoped.id) : -1
  const previewAnchor = previewIdx >= 0 ? anchors[previewIdx]! : null
  const usable = Math.max(0, size.height - capsuleHeight)
  const previewMaxHeightPx = computeTimelinePreviewMaxHeight(usable)
  const previewLayout = useMemo(
    () => (previewAnchor ? selectTimelineTailReplies(previewAnchor, previewMaxHeightPx, botTasksByMessageId) : null),
    [botTasksByMessageId, previewAnchor, previewMaxHeightPx],
  )
  const minMid = Math.min(previewLayout ? Math.ceil(previewLayout.estimatedHeightPx / 2) + 12 : 112, usable / 2)
  const rawMid = usable / 2 + (previewIdx - (anchors.length - 1) / 2) * TICK_PITCH_PX
  const previewTopPx = previewIdx >= 0 ? Math.max(minMid, Math.min(Math.max(minMid, usable - minMid), rawMid)) : 0

  return {
    containerRef, reserveSlot, visible, anchors, activeId,
    highlightedId: scoped.id ?? activeId,
    focusedId: scoped.kind === "focus" ? scoped.id : null,
    previewAnchor, previewLayout,
    previewTopPx, engaged: Boolean(scoped.id), onPreview, onSelectAnchor, onWheelRail,
  }
}
