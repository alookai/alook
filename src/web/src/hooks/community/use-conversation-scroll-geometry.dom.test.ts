import { describe, expect, it, vi } from "vitest"
import { computeBelowCount, type FlatItem } from "@/lib/community/messages/message-list-items"
import {
  captureVisibleAnchor,
  clampScrollTop,
  computeDragAnchorAdjustment,
  computeLoadedBelowCount,
  computeNewDividerVisibility,
  computeTargetScrollTop,
  distanceFromEnd,
  isInteractiveScrollTarget,
  messageContentBounds,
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
    container.append(button, plain)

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

  it("classifies new-divider visibility from DOM rect and falls back to sequence range", () => {
    const items: FlatItem[] = [
      makeMessageItem("m10", 10),
      makeMessageItem("m11", 11),
    ]
    const root = makeScrollRoot({ clientHeight: 300, clientWidth: 400, scrollHeight: 900, scrollTop: 100 })
    const dividerWrapper = document.createElement("div")
    dividerWrapper.dataset.messageDividerFor = "m11"
    const divider = document.createElement("div")
    divider.setAttribute("data-new-divider", "")
    mockRect(divider, { top: 40, bottom: 60, left: 0, right: 400 })
    dividerWrapper.appendChild(divider)
    root.appendChild(dividerWrapper)

    expect(computeNewDividerVisibility(root, {
      items,
      newDividerBefore: "m11",
      newDividerSeq: 11,
      visible: true,
      dataState: "ready",
      viewportInsetEnd: 0,
    })).toBe("visible")

    mockRect(divider, { top: -40, bottom: -10, left: 0, right: 400 })
    expect(computeNewDividerVisibility(root, {
      items,
      newDividerBefore: "m11",
      newDividerSeq: 11,
      visible: true,
      dataState: "ready",
      viewportInsetEnd: 0,
    })).toBe("above")

    expect(computeNewDividerVisibility(root, {
      items,
      newDividerBefore: "m2",
      newDividerSeq: 2,
      visible: true,
      dataState: "ready",
      viewportInsetEnd: 0,
    })).toBe("above")

    expect(computeNewDividerVisibility(root, {
      items,
      newDividerBefore: "m20",
      newDividerSeq: 20,
      visible: true,
      dataState: "ready",
      viewportInsetEnd: 0,
    })).toBe("below")
  })

  it("keeps new-divider visibility visible while the first unread message remains in viewport", () => {
    const items: FlatItem[] = [
      makeMessageItem("m10", 10),
      { kind: "divider", key: "new:msg:m11", messageId: "m11", newDivider: true },
      makeMessageItem("m11", 11),
      makeMessageItem("m12", 12),
    ]
    const root = makeScrollRoot({ clientHeight: 300, clientWidth: 400, scrollHeight: 900, scrollTop: 120 })
    const makeDivider = (forId: string, top: number, bottom: number) => {
      const wrap = document.createElement("div")
      wrap.dataset.messageDividerFor = forId
      const div = document.createElement("div")
      div.setAttribute("data-new-divider", "")
      mockRect(div, { top, bottom, left: 0, right: 400 })
      wrap.appendChild(div)
      return wrap
    }
    const dividerWrapper = makeDivider("m11", -24, -2)
    const msg = document.createElement("div")
    msg.dataset.msgId = "m11"
    mockRect(msg, { top: 2, bottom: 120, left: 0, right: 400 })
    root.append(dividerWrapper, msg)

    const ctx = { items, newDividerBefore: "m11", newDividerSeq: 11, visible: true, dataState: "ready" as const, viewportInsetEnd: 40 }
    expect(computeNewDividerVisibility(root, ctx)).toBe("visible")
    mockRect(msg, { top: -118, bottom: 2, left: 0, right: 400 })
    expect(computeNewDividerVisibility(root, ctx)).toBe("visible")
    mockRect(msg, { top: -120, bottom: 0, left: 0, right: 400 })
    expect(computeNewDividerVisibility(root, ctx)).toBe("above")
    mockRect(msg, { top: 0, bottom: 0, left: 0, right: 400 })
    expect(computeNewDividerVisibility(root, ctx)).toBe("pending")
    mockRect(msg, { top: 10, bottom: 90, left: 450, right: 550 })
    expect(computeNewDividerVisibility(root, ctx)).toBe("pending")

    dividerWrapper.remove()
    mockRect(msg, { top: 10, bottom: 90, left: 0, right: 400 })
    expect(computeNewDividerVisibility(root, ctx)).toBe("visible")
    mockRect(msg, { top: 270, bottom: 350, left: 0, right: 400 })
    expect(computeNewDividerVisibility(root, ctx)).toBe("below")

    msg.remove()
    const makeBridge = (msgEnd: number) => ({
      getTotalSize: () => 900, getListTopOffset: () => 0, findLastIndexAbove: () => 0, findFirstMessageAtOrBelow: () => 0,
      estimatePrefixHeight: () => 0, syncScrollOffset: () => {}, setTransientPinKeys: () => {},
      getItemBounds: (idx: number) => (idx === 1 ? { start: 96, end: 118, size: 22 } : idx === 2 ? { start: 118, end: msgEnd, size: msgEnd - 118 } : null),
    })
    expect(computeNewDividerVisibility(root, ctx, makeBridge(240))).toBe("pending")
    expect(computeNewDividerVisibility(root, ctx, makeBridge(119))).toBe("above")
    root.append(dividerWrapper)
    expect(computeNewDividerVisibility(root, ctx, makeBridge(240))).toBe("pending")
    expect(computeNewDividerVisibility(root, ctx, makeBridge(119))).toBe("above")

    const foldItems: FlatItem[] = [
      { kind: "divider", key: "new:msg:e1", messageId: "e1", newDivider: true },
      { kind: "bot_error_fold", key: "bot-error-fold:e1", groupId: "e1", count: 2, expanded: false, memberIds: ["e1", "e2"], hiddenMessageIds: ["e1"] },
    ]
    const foldRoot = makeScrollRoot({ clientHeight: 300, clientWidth: 400, scrollHeight: 600, scrollTop: 100 })
    const foldRow = document.createElement("div")
    foldRow.dataset.messageRowKey = "bot-error-fold:e1"
    mockRect(foldRow, { top: 0, bottom: 48, left: 0, right: 400 })
    foldRoot.append(makeDivider("e1", -28, -4), foldRow)
    const foldCtx = { items: foldItems, newDividerBefore: "e1", visible: true, dataState: "ready" as const, viewportInsetEnd: 0 }
    expect(computeNewDividerVisibility(foldRoot, foldCtx)).toBe("visible")
    mockRect(foldRow, { top: -48, bottom: 0, left: 0, right: 400 })
    expect(computeNewDividerVisibility(foldRoot, foldCtx)).toBe("above")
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
      newDividerBefore: undefined,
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
})
