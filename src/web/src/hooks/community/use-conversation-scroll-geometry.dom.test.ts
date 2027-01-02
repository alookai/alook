import { describe, expect, it, vi } from "vitest"
import { computeBelowCount, type FlatItem } from "@/lib/community/messages/message-list-items"
import { messageRailTailPaddingEnd } from "@/lib/community/navigation/conversation-layout"
import { markDragDirection } from "./conversation-scroll-drag"
import {
  captureRowKeyAnchor,
  captureVisibleAnchor,
  clampScrollTop,
  computeDragAnchorAdjustment,
  computeLoadedBelowCount,
  computeTargetScrollTop,
  computeTrackedMessageVisibility,
  distanceFromEnd,
  estimatePrependPrefixDelta,
  findMessageIndex,
  isInteractiveScrollTarget,
  isLeadingFirstKeyFoldTransition,
  isUnshiftedUpwardFollowingGeometry,
  isUpwardScrollAwayFromTailGeometry,
  messageContentBounds,
  resolveAnchorBounds,
  resolveClampDrop,
  resolveFollowingScrollAction,
  tryDetachedPureTailAppendGeometry,
} from "./use-conversation-scroll-geometry"

function makeMessageItem(id: string, seq: number): FlatItem {
  return {
    kind: "message",
    key: `msg:${id}`,
    m: {
      id,
      seq,
      type: "chat",
      authorName: "Alice",
      content: `Message ${id}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      grouped: false,
    },
  }
}

function mockRect(el: HTMLElement, rect: { top: number; bottom: number; left?: number; right?: number }) {
  const left = rect.left ?? 0
  const right = rect.right ?? 400
  const height = rect.bottom - rect.top
  const width = right - left
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      top: rect.top,
      bottom: rect.bottom,
      left,
      right,
      width,
      height,
      x: left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  })
}

function makeScrollRoot({
  clientHeight = 300,
  clientWidth = 400,
  scrollHeight = 900,
  scrollTop = 200,
}: {
  clientHeight?: number
  clientWidth?: number
  scrollHeight?: number
  scrollTop?: number
} = {}) {
  const root = document.createElement("div")
  Object.defineProperty(root, "clientHeight", { configurable: true, value: clientHeight })
  Object.defineProperty(root, "clientWidth", { configurable: true, value: clientWidth })
  Object.defineProperty(root, "scrollHeight", { configurable: true, value: scrollHeight })
  Object.defineProperty(root, "scrollTop", { configurable: true, writable: true, value: scrollTop })
  mockRect(root, { top: 0, bottom: clientHeight, left: 0, right: clientWidth })
  return root
}

function appendIndexedRow(rows: HTMLElement, index: number, id: string, top: number, bottom: number) {
  const wrapper = document.createElement("div")
  wrapper.dataset.index = String(index)
  mockRect(wrapper, { top, bottom })
  const row = document.createElement("div")
  row.dataset.messageRowKey = `msg:${id}`
  const body = document.createElement("div")
  body.dataset.msgId = id
  mockRect(body, { top, bottom })
  Object.defineProperty(body, "scrollHeight", { configurable: true, value: bottom - top })
  row.appendChild(body)
  wrapper.appendChild(row)
  rows.appendChild(wrapper)
  return { wrapper, row, body }
}

describe("use-conversation-scroll-geometry", () => {
  it("clamps scrollTop and computes distanceFromEnd within bounds", () => {
    const root = makeScrollRoot({ clientHeight: 300, scrollHeight: 900, scrollTop: 550 })
    expect(clampScrollTop(root, -40)).toBe(0)
    expect(clampScrollTop(root, 250)).toBe(250)
    expect(clampScrollTop(root, 900)).toBe(600)
    expect(distanceFromEnd(root)).toBe(50)
  })

  it("identifies interactive scroll targets accurately", () => {
    const container = document.createElement("div")
    const button = document.createElement("button")
    const span = document.createElement("span")
    button.appendChild(span)
    const plain = document.createElement("p")
    container.appendChild(button)
    container.appendChild(plain)

    expect(isInteractiveScrollTarget(span)).toBe(true)
    expect(isInteractiveScrollTarget(plain)).toBe(false)
    expect(isInteractiveScrollTarget(null)).toBe(false)
  })

  it("computes loaded below count and captures the first visible anchor from indexed rows", () => {
    const items: FlatItem[] = [
      makeMessageItem("m1", 1),
      makeMessageItem("m2", 2),
      makeMessageItem("m3", 3),
      makeMessageItem("m4", 4),
    ]
    const root = makeScrollRoot({ clientHeight: 300, scrollHeight: 900, scrollTop: 200 })
    const content = document.createElement("div")
    const rows = document.createElement("div")
    rows.setAttribute("data-message-rows", "")
    content.appendChild(rows)
    root.appendChild(content)

    appendIndexedRow(rows, 0, "m1", -120, -20)
    appendIndexedRow(rows, 1, "m2", 10, 110)
    appendIndexedRow(rows, 2, "m3", 120, 220)
    appendIndexedRow(rows, 3, "m4", 320, 420)

    expect(computeLoadedBelowCount(items, root, 0)).toBe(1)
    expect(captureVisibleAnchor(root, items, 0)).toEqual({
      anchorId: "m2",
      anchorKey: "msg:m2",
      viewportOffset: 10,
      firstMessageKey: "msg:m1",
    })
  })

  it("computes target scroll offsets for present, start, and center alignments", () => {
    const root = makeScrollRoot({ clientHeight: 300, scrollHeight: 1000, scrollTop: 100 })
    const content = document.createElement("div")
    const rows = document.createElement("div")
    rows.setAttribute("data-message-rows", "")
    content.appendChild(rows)
    root.appendChild(content)

    const { body } = appendIndexedRow(rows, 0, "m2", 250, 310)

    expect(computeTargetScrollTop(root, "present", null, "end", 0)).toEqual({
      top: 700,
      targetEl: null,
      estimated: false,
    })
    expect(computeTargetScrollTop(root, "message", "m2", "start", 0)).toEqual({
      top: 350,
      targetEl: body,
      estimated: false,
    })
    expect(computeTargetScrollTop(root, "message", "m2", "center", 40)).toEqual({
      top: 250,
      targetEl: body,
      estimated: false,
    })
  })

  it("classifies tracked message visibility from virtualizer bounds and DOM fallback across above, visible, below, and none", () => {
    const items: FlatItem[] = [
      makeMessageItem("m10", 10),
      makeMessageItem("m11", 11),
      makeMessageItem("m12", 12),
    ]
    const root = makeScrollRoot({ clientHeight: 300, clientWidth: 400, scrollHeight: 900, scrollTop: 200 })
    const makeBridge = (start: number, end: number) => ({
      getTotalSize: () => 900,
      getListTopOffset: () => 0,
      findLastIndexAbove: () => 1,
      findFirstMessageAtOrBelow: () => 0,
      estimatePrefixHeight: () => 0,
      syncScrollOffset: () => {},
      setTransientPinKeys: () => {},
      getItemBounds: (idx: number) => (idx === 1 ? { start, end, size: end - start } : null),
    })

    expect(computeTrackedMessageVisibility(root, items, null, 40, true, makeBridge(50, 120))).toBe("none")
    expect(computeTrackedMessageVisibility(root, items, "missing", 40, true, makeBridge(50, 120))).toBe("none")
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, false, makeBridge(50, 120))).toBe("none")
    // Fully scrolled above viewport (end - padBottom <= scrollTop)
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, true, makeBridge(50, 120))).toBe("above")
    // Partially visible at top edge
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, true, makeBridge(160, 230))).toBe("visible")
    // Fully inside viewport above composer inset (300 - 40 = 260)
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, true, makeBridge(240, 320))).toBe("visible")
    // Below composer inset (topInRoot = 460 + 8 - 200 = 268 >= 260)
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, true, makeBridge(460, 540))).toBe("below")

    // DOM fallback when no bridge is provided
    const msg = document.createElement("div")
    msg.dataset.msgId = "m11"
    root.appendChild(msg)
    mockRect(msg, { top: 20, bottom: 100 })
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, true)).toBe("visible")
    mockRect(msg, { top: -80, bottom: 2 })
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, true)).toBe("visible")
    mockRect(msg, { top: -80, bottom: 0 })
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, true)).toBe("above")
    mockRect(msg, { top: 260, bottom: 340 })
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, true)).toBe("below")
    mockRect(msg, { top: 258, bottom: 340 })
    expect(computeTrackedMessageVisibility(root, items, "m11", 40, true)).toBe("visible")
  })

  it("computes messageContentBounds from a single rect read without getComputedStyle and counts messages below without slicing", () => {
    const el = document.createElement("div")
    const rectSpy = vi.fn(() => ({
      top: 40,
      bottom: 120,
      left: 0,
      right: 300,
      width: 300,
      height: 80,
      x: 0,
      y: 40,
      toJSON: () => ({}),
    }) as DOMRect)
    Object.defineProperty(el, "getBoundingClientRect", { configurable: true, value: rectSpy })
    const styleSpy = vi.spyOn(window, "getComputedStyle")

    expect(messageContentBounds(el)).toEqual({ top: 40, bottom: 120, height: 80 })
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(styleSpy).not.toHaveBeenCalled()
    styleSpy.mockRestore()

    const items: FlatItem[] = [
      makeMessageItem("m1", 1),
      { kind: "divider", key: "div:1", messageId: "m2", dateLabel: "Today" },
      makeMessageItem("m2", 2),
      makeMessageItem("m3", 3),
      { kind: "trailing", key: "rail:trailing" },
    ]
    expect(computeBelowCount(items, -1)).toBe(3)
    expect(computeBelowCount(items, 0)).toBe(2)
    expect(computeBelowCount(items, 2)).toBe(1)
    expect(computeBelowCount(items, 3)).toBe(0)
  })

  it("avoids double-counting browser scrollTop auto-clamp when shorter append + taller top eviction shrinks maxScroll during active drag", () => {
    // Reproduces mobile browser auto-clamp: scrollHeight 34954 -> 33403 (clientHeight 736, newMaxScroll 32667),
    // prevGeo.scrollTop 33418 auto-clamped to 32667 (-751px) while top eviction removed 3400px above anchor.
    const items: FlatItem[] = [makeMessageItem("m51", 51), makeMessageItem("m380", 380)]
    const prevTop = 33418
    const clientHeight = 736
    const newScrollHeight = 33403
    const newMaxScroll = newScrollHeight - clientHeight // 32667
    const evictedHeight = 3400
    const viewportOffset = 40
    const anchorPrevAbsTop = prevTop + viewportOffset // 33458
    const anchorNowAbsTop = anchorPrevAbsTop - evictedHeight // 30058
    const anchorNowViewportTop = anchorNowAbsTop - newMaxScroll // -2609

    const root = makeScrollRoot({
      clientHeight,
      clientWidth: 390,
      scrollHeight: newScrollHeight,
      scrollTop: newMaxScroll,
    })
    const rows = document.createElement("div")
    rows.setAttribute("data-message-rows", "")
    root.appendChild(rows)
    appendIndexedRow(rows, 1, "m380", anchorNowViewportTop, anchorNowViewportTop + 80)

    const adj = computeDragAnchorAdjustment(
      root,
      { items },
      { anchorId: "m380", anchorKey: "msg:m380", viewportOffset, firstMessageKey: "msg:m1" },
      { clientHeight, clientWidth: 390, scrollHeight: 34954, scrollTop: prevTop },
      "msg:m51",
      true,
    )
    expect(adj).toEqual({ kind: "compensate", delta: -2649 })
    // Applying delta to the already-clamped scrollTop lands at exact 0px anchor error.
    const nextScrollTop = root.scrollTop + (adj.kind === "compensate" ? adj.delta : 0)
    expect(nextScrollTop).toBe(prevTop - evictedHeight)
    expect(anchorNowAbsTop - nextScrollTop).toBe(viewportOffset)
  })

  it("keeps 0px anchor drift when browser clamps scrollTop during commit and row measurement grows maxScroll before layout effect", () => {
    // During React commit, estimated heights shrink maxScroll to 31007 (clamping scrollTop 31950 -> 31007),
    // then row measurement grows maxScroll to 31091 (+84px) before useLayoutEffect runs.
    const items: FlatItem[] = [makeMessageItem("m51", 51), makeMessageItem("m380", 380)]
    const prevTop = 31950
    const clampedTop = 31007
    const clientHeight = 736
    const grownMaxScroll = 31091
    const grownScrollHeight = grownMaxScroll + clientHeight // 31827
    const evictedHeight = 3400
    const viewportOffset = 40
    const anchorPrevAbsTop = prevTop + viewportOffset // 31990
    const anchorNowAbsTop = anchorPrevAbsTop - evictedHeight // 28590
    const anchorNowViewportTop = anchorNowAbsTop - clampedTop // -2417

    const root = makeScrollRoot({
      clientHeight,
      clientWidth: 390,
      scrollHeight: grownScrollHeight,
      scrollTop: clampedTop,
    })
    const rows = document.createElement("div")
    rows.setAttribute("data-message-rows", "")
    root.appendChild(rows)
    appendIndexedRow(rows, 1, "m380", anchorNowViewportTop, anchorNowViewportTop + 80)

    const adj = computeDragAnchorAdjustment(
      root,
      { items },
      { anchorId: "m380", anchorKey: "msg:m380", viewportOffset, firstMessageKey: "msg:m1" },
      { clientHeight, clientWidth: 390, scrollHeight: 34954, scrollTop: prevTop },
      "msg:m51",
      true,
    )
    expect(adj).toEqual({ kind: "compensate", delta: -2457 })
    const nextScrollTop = root.scrollTop + (adj.kind === "compensate" ? adj.delta : 0)
    expect(nextScrollTop).toBe(prevTop - evictedHeight)
    expect(anchorNowAbsTop - nextScrollTop).toBe(viewportOffset)
  })

  it("preserves tracked user upward drag on prefix change and keeps non-prefix shrink guards intact", () => {
    const items: FlatItem[] = [makeMessageItem("m51", 51), makeMessageItem("m380", 380)]
    const clientHeight = 736
    const newScrollHeight = 33403
    const newMaxScroll = newScrollHeight - clientHeight // 32667
    const prevTop = 33418
    const viewportOffset = 40

    // Case 1: User dragged upward by -1000px to 32418 (tracked by onScroll so anchor.viewportOffset = 1040, prevGeo.scrollTop = 32418),
    // then top eviction removes 3400px above the anchor without triggering a browser clamp.
    const draggedTop = 32418
    const draggedViewportOffset = viewportOffset + (prevTop - draggedTop) // 1040
    const anchorNowAbsTop = prevTop + viewportOffset - 3400 // 30058
    const rootDragged = makeScrollRoot({
      clientHeight,
      clientWidth: 390,
      scrollHeight: newScrollHeight,
      scrollTop: draggedTop,
    })
    const rows1 = document.createElement("div")
    rows1.setAttribute("data-message-rows", "")
    rootDragged.appendChild(rows1)
    appendIndexedRow(rows1, 1, "m380", anchorNowAbsTop - draggedTop, anchorNowAbsTop - draggedTop + 80)

    const draggedAdj = computeDragAnchorAdjustment(
      rootDragged,
      { items },
      { anchorId: "m380", anchorKey: "msg:m380", viewportOffset: draggedViewportOffset, firstMessageKey: "msg:m1" },
      { clientHeight, clientWidth: 390, scrollHeight: 34954, scrollTop: draggedTop },
      "msg:m51",
      true,
    )
    expect(draggedAdj).toEqual({ kind: "compensate", delta: -3400 })
    const nextDraggedTop = draggedTop + (draggedAdj.kind === "compensate" ? draggedAdj.delta : 0)
    expect(nextDraggedTop).toBe(draggedTop - 3400)
    expect(anchorNowAbsTop - nextDraggedTop).toBe(draggedViewportOffset)

    // Case 2: Non-prefix above-anchor shrink (-1551px) with browser auto-clamp (-751px) writes only remaining -800px.
    const shrunkAnchorAbsTop = prevTop + viewportOffset - 1551
    const rootShrinkAbove = makeScrollRoot({
      clientHeight,
      clientWidth: 390,
      scrollHeight: newScrollHeight,
      scrollTop: newMaxScroll,
    })
    const rows2 = document.createElement("div")
    rows2.setAttribute("data-message-rows", "")
    rootShrinkAbove.appendChild(rows2)
    appendIndexedRow(rows2, 1, "m380", shrunkAnchorAbsTop - newMaxScroll, shrunkAnchorAbsTop - newMaxScroll + 80)

    const shrinkAboveAdj = computeDragAnchorAdjustment(
      rootShrinkAbove,
      { items },
      { anchorId: "m380", anchorKey: "msg:m380", viewportOffset, firstMessageKey: "msg:m51" },
      { clientHeight, clientWidth: 390, scrollHeight: 34954, scrollTop: prevTop },
      "msg:m51",
      false,
    )
    expect(shrinkAboveAdj).toEqual({ kind: "compensate", delta: -800 })
    expect(newMaxScroll + (shrinkAboveAdj.kind === "compensate" ? shrinkAboveAdj.delta : 0)).toBe(prevTop - 1551)

    // Case 3: Non-prefix below-anchor shrink (-1551px) with browser auto-clamp produces 0 content drift -> no-op.
    const unchangedAnchorAbsTop = prevTop + viewportOffset
    const rootShrinkBelow = makeScrollRoot({
      clientHeight,
      clientWidth: 390,
      scrollHeight: newScrollHeight,
      scrollTop: newMaxScroll,
    })
    const rows3 = document.createElement("div")
    rows3.setAttribute("data-message-rows", "")
    rootShrinkBelow.appendChild(rows3)
    appendIndexedRow(rows3, 1, "m380", unchangedAnchorAbsTop - newMaxScroll, unchangedAnchorAbsTop - newMaxScroll + 80)

    const shrinkBelowAdj = computeDragAnchorAdjustment(
      rootShrinkBelow,
      { items },
      { anchorId: "m380", anchorKey: "msg:m380", viewportOffset, firstMessageKey: "msg:m51" },
      { clientHeight, clientWidth: 390, scrollHeight: 34954, scrollTop: prevTop },
      "msg:m51",
      false,
    )
    expect(shrinkBelowAdj).toEqual({ kind: "none" })
  })

  it("hits detached pure-tail-append fast-path only when 0px anchor drift and layout guards hold, and reuses knownGeo in computeLoadedBelowCount", () => {
    const items: FlatItem[] = [
      makeMessageItem("m1", 1),
      makeMessageItem("m2", 2),
      makeMessageItem("m3", 3),
      makeMessageItem("m4", 4),
    ]
    const root = makeScrollRoot({ clientHeight: 400, clientWidth: 600, scrollHeight: 1600, scrollTop: 400 })
    const makeBridge = (anchorStart: number, totalSize: number) => ({
      getTotalSize: () => totalSize,
      getListTopOffset: () => 0,
      getItemBounds: (idx: number) => (idx === 1 ? { start: anchorStart, end: anchorStart + 80, size: 80 } : { start: idx * 80, end: (idx + 1) * 80, size: 80 }),
      findLastIndexAbove: (offset: number) => (offset >= 750 ? 2 : 1),
      findFirstMessageAtOrBelow: () => 1,
      estimatePrefixHeight: () => 0,
      syncScrollOffset: () => {},
      setTransientPinKeys: () => {},
    })
    const baseSynced = {
      root,
      mode: "detached" as const,
      itemsLength: 3,
      firstKey: "msg:m1",
      tailKey: "msg:m3",
      totalSize: 1600,
      tailPaddingEnd: 16,
      viewportInsetEnd: 0,
      dataState: "ready" as const,
      hasMoreNewer: false,
      trackedMessageId: null,
    }
    const baseGeo = { clientHeight: 400, clientWidth: 600, scrollHeight: 1600, scrollTop: 400, tailPaddingEnd: 16 }
    // Anchor at index 1 (start = 420, default padTop = 8, scrollTop = 400 -> viewportOffset = 28).
    const anchor = { anchorId: "m2", anchorKey: "msg:m2", viewportOffset: 28, firstMessageKey: "msg:m1" }
    const baseParams = {
      root,
      items,
      anchor,
      bridge: makeBridge(420, 1680),
      lastGeometry: baseGeo,
      lastSyncedLayout: baseSynced,
      firstKey: "msg:m1",
      tailKey: "msg:m4",
      hadPrevFirst: "msg:m1",
      hadPrevTail: "msg:m3",
      leadingChanged: false,
      tailPaddingEnd: 16,
      viewportInsetEnd: 0,
      hasMoreNewer: false,
      scrollBookkeepingNeedsAnchor: false,
      hasPendingJump: false,
      hasPreviewAnchor: false,
    }

    // Valid pure tail append with 0px drift -> fast-path updates scrollHeight cleanly.
    const hit = tryDetachedPureTailAppendGeometry(baseParams)
    expect(hit).toEqual({ ...baseGeo, scrollHeight: 1680 })

    // computeLoadedBelowCount with knownGeo must compute count without reading DOM scrollHeight/clientHeight.
    const shSpy = vi.fn(() => 9999)
    Object.defineProperty(root, "scrollHeight", { configurable: true, get: shSpy })
    expect(computeLoadedBelowCount(items, root, 0, baseParams.bridge, hit)).toBe(1)
    expect(shSpy).not.toHaveBeenCalled()

    // Guard aborts: scrollBookkeepingNeedsAnchor, tailPaddingEnd change, viewportInsetEnd change,
    // hasMoreNewer change, underfilled scroller, prepend, and >0.5px anchor drift.
    expect(tryDetachedPureTailAppendGeometry({ ...baseParams, scrollBookkeepingNeedsAnchor: true })).toBeNull()
    expect(tryDetachedPureTailAppendGeometry({ ...baseParams, tailPaddingEnd: 32 })).toBeNull()
    expect(tryDetachedPureTailAppendGeometry({ ...baseParams, viewportInsetEnd: 40 })).toBeNull()
    expect(tryDetachedPureTailAppendGeometry({ ...baseParams, hasMoreNewer: true })).toBeNull()
    expect(tryDetachedPureTailAppendGeometry({ ...baseParams, lastGeometry: { ...baseGeo, scrollHeight: 380 } })).toBeNull()
    expect(tryDetachedPureTailAppendGeometry({ ...baseParams, firstKey: "msg:m0" })).toBeNull()
    expect(tryDetachedPureTailAppendGeometry({ ...baseParams, bridge: makeBridge(422, 1680) })).toBeNull()
  })

  it("captures fold-row anchors, resolves folded-away detached anchors directly to mounted fold-row DOM rects, and distinguishes leading-chain fold transitions from prepends", () => {
    const foldCollapsed: FlatItem = {
      kind: "message_chain_fold",
      key: "message-chain-fold:b1",
      groupId: "b1",
      count: 2,
      expanded: false,
      memberIds: ["b1", "b2"],
      hiddenMessageIds: ["b1", "b2"],
      participants: [{ id: "bot-1", name: "Bot" }],
    }
    const foldExpanded: FlatItem = { ...foldCollapsed, expanded: true }
    const b1: FlatItem = {
      kind: "message",
      key: "msg:id:b1",
      m: { id: "b1", seq: 1, type: "chat", authorName: "Bot", content: "step 1", createdAt: "2026-01-01T00:00:00Z", grouped: false },
    }
    const b3: FlatItem = {
      kind: "message",
      key: "msg:id:b3",
      m: { id: "b3", seq: 3, type: "chat", authorName: "Bot", content: "final", createdAt: "2026-01-01T00:00:20Z", grouped: false },
    }
    const b2: FlatItem = {
      kind: "message",
      key: "msg:id:b2",
      m: { id: "b2", seq: 2, type: "chat", authorName: "Bot", content: "step 2", createdAt: "2026-01-01T00:00:10Z", grouped: true },
    }
    const h1: FlatItem = {
      kind: "message",
      key: "msg:id:h1",
      m: { id: "h1", seq: 2, type: "chat", authorName: "Human", content: "interleaved", createdAt: "2026-01-01T00:00:05Z", grouped: false },
    }
    const older: FlatItem = {
      kind: "message",
      key: "msg:id:old0",
      m: { id: "old0", seq: 0, type: "chat", authorName: "Human", content: "older", createdAt: "2026-01-01T00:00:00Z", grouped: false },
    }
    const foldExpandedWithOlder: FlatItem = {
      ...foldExpanded,
      count: 3,
      memberIds: ["old0", "b1", "b2"],
      hiddenMessageIds: ["old0", "b1", "b2"],
    }

    const foldCollapsedWithReply: Extract<FlatItem, { kind: "message_chain_fold" }> = {
      ...foldCollapsed,
      replyTo: { id: "root-0", authorName: "Human", text: "root prompt" },
    }
    const foldMergedPrepend: FlatItem = {
      ...foldCollapsedWithReply,
      groupId: "b0",
      memberIds: ["b0", "b1"],
      hiddenMessageIds: ["b0", "b1"],
    }
    const dayDivider: FlatItem = {
      kind: "divider",
      key: "date:b1",
      messageId: "b1",
      dateLabel: "Jan 2",
    }
    const unreadDivider: FlatItem = {
      kind: "divider",
      key: "new:b2",
      messageId: "b2",
      newDivider: true,
    }

    // Leading fold collapse (msg:id:b1 -> msg:id:b3) & expand (msg:id:b3 -> msg:id:b1) are NOT prepends.
    const leading: FlatItem = { kind: "leading", key: "rail:leading", leadingState: "hero" }
    expect(isLeadingFirstKeyFoldTransition([], "msg:id:b1", "msg:id:b3")).toBe(false)
    expect(isLeadingFirstKeyFoldTransition([leading, foldCollapsed, b3], "msg:id:b1", "msg:id:b3")).toBe(true)
    expect(isLeadingFirstKeyFoldTransition([leading, foldExpanded, b1, b2, b3], "msg:id:b3", "msg:id:b1")).toBe(true)
    // Same-day interleaved leading chain without a date divider IS a fold transition.
    expect(isLeadingFirstKeyFoldTransition([h1, foldCollapsedWithReply, b3], "msg:id:b1", "msg:id:h1")).toBe(true)
    // Same-day unread divider between firstMsgIdx and replyTo fold STILL counts as a leading fold transition.
    expect(isLeadingFirstKeyFoldTransition([h1, unreadDivider, foldCollapsedWithReply, b3], "msg:id:b1", "msg:id:h1")).toBe(true)
    // Cross-day divider between firstMsgIdx and fold, OR non-replyTo fold after firstMsgIdx, is NOT a leading fold transition.
    expect(isLeadingFirstKeyFoldTransition([h1, dayDivider, foldCollapsedWithReply, b3], "msg:id:b1", "msg:id:h1")).toBe(false)
    expect(isLeadingFirstKeyFoldTransition([h1, foldCollapsed, b3], "msg:id:b1", "msg:id:h1")).toBe(false)
    // Real older-page prepend [old0, b0] merging with initial top [b1, b2] into fold(b0, b1) (prevFirstKey=b1 at hiddenMessageIds[1]) MUST return false!
    expect(isLeadingFirstKeyFoldTransition([older, foldMergedPrepend, b2], "msg:id:b1", "msg:id:old0")).toBe(false)
    expect(isLeadingFirstKeyFoldTransition([leading, foldMergedPrepend, b2], "msg:id:b1", "msg:id:b2")).toBe(false)
    // Real pagination prepend (old0 prepended before b3, before expanded fold, OR joining an already-expanded leading fold) is NOT a fold transition!
    expect(isLeadingFirstKeyFoldTransition([older, foldCollapsed, b3], "msg:id:b3", "msg:id:old0")).toBe(false)
    expect(isLeadingFirstKeyFoldTransition([older, foldExpanded, b1, b2, b3], "msg:id:b1", "msg:id:old0")).toBe(false)
    expect(isLeadingFirstKeyFoldTransition([leading, foldExpandedWithOlder, older, b1, b2, b3], "msg:id:b1", "msg:id:old0")).toBe(false)

    // captureRowKeyAnchor & resolveAnchorBounds (both fold-row anchor and folded-away message anchor without virtualizerBridge).
    const root = makeScrollRoot({ clientHeight: 300, scrollHeight: 900, scrollTop: 120 })
    const foldEl = document.createElement("div")
    foldEl.dataset.messageRowKey = "message-chain-fold:b1"
    mockRect(foldEl, { top: 44, bottom: 100 })
    root.appendChild(foldEl)

    const pinned = captureRowKeyAnchor(root, [foldCollapsed, b3], "message-chain-fold:b1")
    expect(pinned).toEqual({
      anchorId: "",
      anchorKey: "message-chain-fold:b1",
      viewportOffset: 44,
      firstMessageKey: "msg:id:b3",
    })
    expect(resolveAnchorBounds(root, { items: [foldCollapsed, b3] }, pinned!)).toEqual({ top: 44, bottom: 100, height: 56 })
    // Detached anchor on b2 (now hidden inside message-chain-fold:b1) resolves to mounted foldEl without virtualizerBridge.
    expect(
      resolveAnchorBounds(root, { items: [foldCollapsed, b3] }, {
        anchorId: "b2",
        anchorKey: "msg:id:b2",
        viewportOffset: 44,
        firstMessageKey: "msg:id:b3",
      }),
    ).toEqual({ top: 44, bottom: 100, height: 56 })

    // When fold row is not mounted in DOM, captureRowKeyAnchor falls back to virtualizerBridge bounds.
    foldEl.remove()
    const bridge = {
      getTotalSize: () => 900,
      getListTopOffset: () => 0,
      getItemBounds: (idx: number) => (idx === 0 ? { start: 180, end: 236, size: 56 } : null),
      findLastIndexAbove: () => -1,
      findFirstMessageAtOrBelow: () => null,
      estimatePrefixHeight: () => 0,
      syncScrollOffset: vi.fn(),
      setTransientPinKeys: vi.fn(),
    }
    expect(captureRowKeyAnchor(root, [foldCollapsed, b3], "message-chain-fold:b1", bridge)).toEqual({
      anchorId: "",
      anchorKey: "message-chain-fold:b1",
      viewportOffset: 60,
      firstMessageKey: "msg:id:b3",
    })
    expect(captureRowKeyAnchor(null, [foldCollapsed, b3], "message-chain-fold:b1")).toBeNull()
    expect(captureRowKeyAnchor(root, [foldCollapsed, b3], "missing-key", bridge)).toBeNull()

    const prefixBridge = { ...bridge, estimatePrefixHeight: (_items: readonly FlatItem[], count: number) => count * 80 }
    expect(estimatePrependPrefixDelta([older, b3], null, prefixBridge)).toBe(0)
    expect(estimatePrependPrefixDelta([older, b3], "msg:id:old0", prefixBridge)).toBe(0)
    expect(estimatePrependPrefixDelta([older, b3], "msg:id:b3", bridge)).toBe(0)
    expect(estimatePrependPrefixDelta([older, b3], "msg:id:b3", prefixBridge)).toBe(80)

    // computeDragAnchorAdjustment falls back to estimatePrependPrefixDelta when the detached anchor is absent during prefix change.
    expect(
      computeDragAnchorAdjustment(
        root,
        { items: [older, b3], virtualizerBridge: prefixBridge },
        { anchorId: "missing", anchorKey: "msg:id:missing", viewportOffset: 40, firstMessageKey: "msg:id:b3" },
        { clientHeight: 300, clientWidth: 400, scrollHeight: 900, scrollTop: 120 },
        "msg:id:old0",
        true,
      ),
    ).toEqual({ kind: "compensate", delta: 80 })
  })

  it("preserves top floating-bar clearance in computeTargetScrollTop for start, short, and tall jumps", () => {
    const root = makeScrollRoot({ clientHeight: 400, scrollHeight: 2000, scrollTop: 100 })
    const shortEl = document.createElement("div")
    shortEl.dataset.msgId = "m_short"
    mockRect(shortEl, { top: 400, bottom: 440 }) // absTop = 500, height = 40
    const tallEl = document.createElement("div")
    tallEl.dataset.msgId = "m_tall"
    mockRect(tallEl, { top: 700, bottom: 1120 }) // absTop = 800, height = 420 (> usable 300)
    root.appendChild(shortEl)
    root.appendChild(tallEl)

    // align="start" reserves 64px top clearance.
    expect(computeTargetScrollTop(root, "message", "m_short", "start", 36, undefined, undefined, 64)?.top).toBe(436)
    // Short message centers inside usable band [64, 364] (usable=300, offset=64+130=194 -> 500-194=306).
    expect(computeTargetScrollTop(root, "message", "m_short", "center", 36, undefined, undefined, 64)?.top).toBe(306)
    // Tall message clamps top to 64px below viewport top instead of sliding behind the floating pin bar.
    expect(computeTargetScrollTop(root, "message", "m_tall", "center", 36, undefined, undefined, 64)?.top).toBe(736)

    // Same clearance holds for virtualizer bridge estimates.
    const items: FlatItem[] = [makeMessageItem("m_v", 1)]
    const bridge = {
      getTotalSize: () => 2000,
      getListTopOffset: () => 64,
      getItemBounds: () => ({ start: 500, end: 950, size: 450 }),
      findLastIndexAbove: () => -1,
      findFirstMessageAtOrBelow: () => 0,
      estimatePrefixHeight: () => 0,
      syncScrollOffset: vi.fn(),
      setTransientPinKeys: vi.fn(),
    }
    expect(computeTargetScrollTop(root, "message", "m_v", "center", 36, items, bridge, 64)?.top).toBe(500)
    expect(computeTargetScrollTop(root, "message", "m_v", "start", 36, items, bridge, 64)?.top).toBe(500)
  })

  it("computes resolveClampDrop bounds and respects maxClampDrop in isUpwardScrollAwayFromTailGeometry", () => {
    expect(resolveClampDrop(null, null)).toBe(0)
    expect(resolveClampDrop(1000, 920)).toBe(80)
    expect(resolveClampDrop(920, 1000)).toBe(0)
    const prev = { clientHeight: 400, clientWidth: 320, scrollHeight: 1600, scrollTop: 1200, tailPaddingEnd: 0 }
    const clamped = { clientHeight: 400, clientWidth: 320, scrollHeight: 1700, scrollTop: 1120, tailPaddingEnd: 0 }
    expect(isUpwardScrollAwayFromTailGeometry(prev, clamped, 0)).toBe(true)
    expect(isUpwardScrollAwayFromTailGeometry(prev, clamped, 0, 80)).toBe(false)
    expect(isUpwardScrollAwayFromTailGeometry(prev, { ...clamped, scrollTop: 1119 }, 0, 80)).toBe(true)
  })

  it("handles private_event_fold anchoring, leading-fold classification, tail padding, and detached fast-path", () => {
    const foldItem: FlatItem = {
      kind: "private_event_fold",
      key: "private-event-fold:sys:s1",
      groupId: "sys:s1",
      memberGroupIds: ["sys:s1", "sys:s2", "sys:s3", "sys:s4"],
      hiddenMessageIds: ["s1", "s2"],
      count: 2,
      expanded: false,
      paddingTop: 4,
      paddingBottom: 2,
    }
    const items: FlatItem[] = [foldItem, makeMessageItem("s3", 3), makeMessageItem("s4", 4)]
    expect(findMessageIndex(items, "s1")).toBe(0)
    expect(isLeadingFirstKeyFoldTransition(items, "msg:id:s1", "msg:s3")).toBe(true)

    const root = makeScrollRoot({ clientHeight: 500, scrollHeight: 1500, scrollTop: 100 })
    const foldRow = document.createElement("div")
    foldRow.setAttribute("data-message-row-key", foldItem.key)
    mockRect(foldRow, { top: 40, bottom: 68 })
    root.appendChild(foldRow)
    expect(resolveAnchorBounds(root, { items }, {
      anchorId: "s1",
      anchorKey: "msg:id:s1",
      viewportOffset: 40,
      firstMessageKey: "msg:s3",
    })).toEqual({ top: 40, bottom: 68, height: 28 })

    // Tail private_event / private_event_fold preserve bottom padding parity with message rows.
    expect(messageRailTailPaddingEnd({ ...foldItem, paddingBottom: 4 }, 40)).toBe(36)
    expect(messageRailTailPaddingEnd({
      kind: "private_event",
      key: "pe:1",
      event: {
        id: "1",
        eventKind: "schedule",
        source: "Schedule",
        summary: "Job",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      paddingBottom: 4,
    }, 40)).toBe(36)

    // Detached pure-tail private_event_fold update stays on zero-DOM fast path when anchor offset is unchanged.
    const tailFoldItems: FlatItem[] = [
      makeMessageItem("m1", 1),
      makeMessageItem("m2", 2),
      { ...foldItem, key: "private-event-fold:pe-1", groupId: "pe-1", collapseAll: true, count: 8 },
    ]
    const fastGeo = tryDetachedPureTailAppendGeometry({
      root,
      items: tailFoldItems,
      anchor: { anchorId: "m1", anchorKey: "msg:m1", viewportOffset: 28, firstMessageKey: "msg:m1" },
      bridge: {
        getTotalSize: () => 1524,
        getListTopOffset: () => 0,
        getItemBounds: (idx) => (idx === 0 ? { start: 120, end: 200, size: 80 } : null),
        findLastIndexAbove: () => 0,
        findFirstMessageAtOrBelow: () => 0,
        estimatePrefixHeight: () => 0,
        syncScrollOffset: vi.fn(),
        setTransientPinKeys: vi.fn(),
      },
      lastGeometry: { clientHeight: 500, clientWidth: 390, scrollHeight: 1500, scrollTop: 100, tailPaddingEnd: 36 },
      lastSyncedLayout: {
        root,
        mode: "detached",
        itemsLength: 3,
        firstKey: "msg:m1",
        tailKey: "msg:m2",
        totalSize: 1500,
        tailPaddingEnd: 36,
        viewportInsetEnd: 40,
        dataState: "ready",
        hasMoreNewer: false,
        trackedMessageId: null,
      },
      firstKey: "msg:m1",
      tailKey: "msg:m2",
      hadPrevFirst: "msg:m1",
      hadPrevTail: "msg:m2",
      leadingChanged: false,
      tailPaddingEnd: 36,
      viewportInsetEnd: 40,
      hasMoreNewer: false,
      scrollBookkeepingNeedsAnchor: false,
      hasPendingJump: false,
      hasPreviewAnchor: false,
    })
    expect(fastGeo).toEqual({
      clientHeight: 500,
      clientWidth: 390,
      scrollHeight: 1524,
      scrollTop: 100,
      tailPaddingEnd: 36,
    })
  })

  it("guards tailOffsetPx latching, monotonic shrink, DPR tolerance, and unshifted upward geometry", () => {
    const baseGeo = { clientHeight: 500, clientWidth: 390, scrollHeight: 1500, scrollTop: 990, tailPaddingEnd: 32 }
    const prevGeo = { clientHeight: 500, clientWidth: 390, scrollHeight: 1500, scrollTop: 1000, tailPaddingEnd: 32 }
    expect(isUnshiftedUpwardFollowingGeometry(null, baseGeo, 32, 0)).toBe(false)
    expect(isUnshiftedUpwardFollowingGeometry(prevGeo, baseGeo, 32, 0)).toBe(true)
    expect(isUnshiftedUpwardFollowingGeometry(prevGeo, baseGeo, 32, 10)).toBe(false)

    // Pre-settlement (!readReady) or missing prevGeo never latches tailOffsetPx and self-heals when entryResolved.
    expect(resolveFollowingScrollAction({
      initialSettled: true, readReady: false, entryResolved: true, hasPrevGeo: true, canAutoPin: true,
      geo: baseGeo, prevTop: 1000, clampDrop: 0, dist: 10, tailOffsetPx: 0,
    })).toEqual({ kind: "repin" })
    expect(resolveFollowingScrollAction({
      initialSettled: true, readReady: true, entryResolved: true, hasPrevGeo: false, canAutoPin: true,
      geo: baseGeo, prevTop: 990, clampDrop: 0, dist: 10, tailOffsetPx: 0,
    })).toEqual({ kind: "repin" })
    // Android DPR fractional residual (0.75px <= 2px) keeps tailOffsetPx = 0 with no repin loop.
    expect(resolveFollowingScrollAction({
      initialSettled: true, readReady: true, entryResolved: true, hasPrevGeo: true, canAutoPin: true,
      geo: { ...baseGeo, scrollTop: 999.25 }, prevTop: 999.25, clampDrop: 0, dist: 0.75, tailOffsetPx: 0,
    })).toEqual({ kind: "keep" })
    // Settled upward scroll within 40px latches exact offset; beyond 40px detaches; >40px without upward keeps.
    expect(resolveFollowingScrollAction({
      initialSettled: true, readReady: true, entryResolved: true, hasPrevGeo: true, canAutoPin: true,
      geo: { ...baseGeo, scrollTop: 960 }, prevTop: 1000, clampDrop: 0, dist: 40, tailOffsetPx: 0,
    })).toEqual({ kind: "set-offset", tailOffsetPx: 40 })
    expect(resolveFollowingScrollAction({
      initialSettled: true, readReady: true, entryResolved: true, hasPrevGeo: true, canAutoPin: true,
      geo: { ...baseGeo, scrollTop: 959 }, prevTop: 1000, clampDrop: 0, dist: 41, tailOffsetPx: 0,
    })).toEqual({ kind: "detach" })
    expect(resolveFollowingScrollAction({
      initialSettled: true, readReady: true, entryResolved: true, hasPrevGeo: true, canAutoPin: true,
      geo: { ...baseGeo, scrollTop: 959 }, prevTop: 959, clampDrop: 0, dist: 41, tailOffsetPx: 0,
    })).toEqual({ kind: "keep" })
    // Non-upward scroll when tailOffsetPx > 0 shrinks monotonically and zeroes at <= 0.5px.
    expect(resolveFollowingScrollAction({
      initialSettled: true, readReady: true, entryResolved: true, hasPrevGeo: true, canAutoPin: true,
      geo: { ...baseGeo, scrollTop: 990 }, prevTop: 970, clampDrop: 0, dist: 10, tailOffsetPx: 30,
    })).toEqual({ kind: "set-offset", tailOffsetPx: 10 })
    expect(resolveFollowingScrollAction({
      initialSettled: true, readReady: true, entryResolved: true, hasPrevGeo: true, canAutoPin: true,
      geo: { ...baseGeo, scrollTop: 1000 }, prevTop: 990, clampDrop: 0, dist: 0, tailOffsetPx: 10,
    })).toEqual({ kind: "set-offset", tailOffsetPx: 0 })

    // markDragDirection marks upward away-from-bottom and downward drags across touch and pointers.
    const touch = { startY: 100, interactive: false, draggedUp: false, draggedDown: false }
    const ptr = { startY: 100, interactive: false, draggedUp: false, draggedDown: false }
    const pointers = new Map([[1, ptr]])
    markDragDirection(touch, pointers, -10, 20)
    expect(touch.draggedUp).toBe(true)
    expect(ptr.draggedUp).toBe(true)
    markDragDirection(touch, pointers, 10, 0)
    expect(touch.draggedDown).toBe(true)
    expect(ptr.draggedDown).toBe(true)
  })
})
