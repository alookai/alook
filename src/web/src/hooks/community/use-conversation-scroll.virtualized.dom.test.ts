import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, createMatchMediaMock, fireEvent, render } from "@/test/react-dom-harness"
import {
  bodyTop,
  installMessageScrollFixture,
  resize,
  resizeMeasureBeforeScroll,
  restoreMessageScrollFixture,
  runFrames,
  scrollFixture,
} from "@/test/message-scroll-fixture"
import { useHtmlPreviewViewport } from "./use-html-preview-viewport"
import { tid } from "@/lib/community/testids"
import type { Msg } from "@/lib/community/models/message"
import { clearMessageListHeightCache, getCachedItemSize } from "@/components/community/messages/list/message-list-height-cache"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "@/components/community/messages/composer/conversation-footer-shell"
import { MessageList } from "@/components/community/messages/list/message-list"

const scrollState = vi.hoisted(() => ({
  current: null as ReturnType<typeof import("./use-conversation-scroll").useConversationScroll> | null,
}))

vi.mock("./use-conversation-scroll", async (importOriginal) => {
  const original = await importOriginal<typeof import("./use-conversation-scroll")>()
  return {
    ...original,
    useConversationScroll: (input: Parameters<typeof original.useConversationScroll>[0]) => {
      const result = original.useConversationScroll(input)
      scrollState.current = result
      return result
    },
  }
})
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("@/components/community/messages/message-row", () => ({
  MessageRow: ({ m }: { m: Msg }) => React.createElement("div", { "data-mock-row": m.id }, m.content ?? m.id),
}))
vi.mock("@/components/ui/number-ticker", () => ({
  NumberTicker: ({ value }: { value: number }) => React.createElement("span", null, value),
}))

function makeMessage(index: number, overrides: Partial<Msg> = {}): Msg {
  return {
    id: `m${index}`,
    seq: index + 1,
    type: "chat",
    authorId: index % 3 === 0 ? "alice" : "bob",
    authorName: index % 3 === 0 ? "Alice" : "Bob",
    content: `Message body ${index}`,
    createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(),
    ...overrides,
  }
}

function makeMessages(count: number, startIndex = 0): Msg[] {
  return Array.from({ length: count }, (_, offset) => makeMessage(startIndex + offset))
}

function mountedIndices(root: HTMLElement): number[] {
  const rowsEl = root.querySelector<HTMLElement>("[data-message-rows]")!
  return Array.from(rowsEl.children)
    .map((child) => Number((child as HTMLElement).dataset.index))
    .filter(Number.isInteger)
}

function firstVisibleMessageId(root: HTMLElement): string {
  const viewport = root.getBoundingClientRect()
  const el = Array.from(root.querySelectorAll<HTMLElement>("[data-msg-id]")).find((node) => {
    const rect = node.getBoundingClientRect()
    return rect.bottom > viewport.top + 1 && rect.top < viewport.bottom - 1
  })
  if (!el?.dataset.msgId) throw new Error("Expected at least one visible mounted message")
  return el.dataset.msgId
}

function messageAtViewportTop(root: HTMLElement): string {
  const viewport = root.getBoundingClientRect()
  const nodes = Array.from(root.querySelectorAll<HTMLElement>("[data-msg-id]"))
  let lastAtOrAbove: HTMLElement | null = null
  for (const node of nodes) {
    const rect = node.getBoundingClientRect()
    if (rect.top <= viewport.top + 1) {
      lastAtOrAbove = node
    } else {
      break
    }
  }
  const chosen = lastAtOrAbove ?? nodes[0]
  if (!chosen?.dataset.msgId) throw new Error("Expected at least one mounted message")
  return chosen.dataset.msgId
}

beforeEach(() => {
  clearMessageListHeightCache()
  scrollState.current = null
  installMessageScrollFixture()
})

afterEach(() => {
  restoreMessageScrollFixture()
  clearMessageListHeightCache()
})

function PreviewViewport({ height, expanded = true }: { height: number; expanded?: boolean }) {
  const rootRef = React.useRef<HTMLDivElement>(null)
  const frameRef = React.useRef<HTMLIFrameElement>(null)
  const { attachRoot, renderedHeight } = useHtmlPreviewViewport({ rootRef, frameRef, naturalHeight: height, expanded })
  return React.createElement("div", { ref: attachRoot, tabIndex: 0, style: { height: renderedHeight } })
}

describe("MessageList virtualized scroll integration", () => {
  it.each([
    { cause: "tall document", delta: 713, expected: 0 },
    { cause: "short document", delta: -79, expected: 0 },
    { cause: "recent wheel", delta: 713, expected: 713 },
    { cause: "held touch", delta: 713, expected: 713 },
    { cause: "focused preview", delta: 713, expected: 713 },
    { cause: "explicit collapse", delta: -79, expected: -79 },
    { cause: "no following text", delta: 713, expected: 713 },
    { cause: "text outside the viewport", delta: 713, expected: 713 },
    { cause: "keyboard scroll", delta: 713, expected: 713 },
    { cause: "unmounted preview", delta: 713, expected: 713 },
  ])("uses visible text below clipped HTML only for an idle automatic resize: $cause", ({ cause, delta, expected }) => {
    const view = render(React.createElement(MessageList, {
      channelId: "chan-preview",
      channel: "general",
      messages: makeMessages(50),
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    }))
    resize()
    const root = view.getByTestId(tid.messageScroller)
    fireEvent.wheel(root, { deltaY: -400 })
    act(() => root.scrollTo({ top: 1800 }))
    runFrames()
    const id = firstVisibleMessageId(root)
    const nextId = `m${Number(id.slice(1)) + 1}`
    scrollFixture.bodyHeights.set(id, 320)
    resize()
    const preview = root.querySelector<HTMLElement>(`[data-mock-row="${id}"]`)!
    const next = root.querySelector<HTMLElement>(`[data-mock-row="${nextId}"]`)!
    const frame = render(React.createElement(PreviewViewport, { height: 320 }), { container: preview })
    if (cause !== "no following text") next.setAttribute("data-community-message-body", "")
    const createRange = document.createRange.bind(document)
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = createRange()
      range.getBoundingClientRect = () => DOMRect.fromRect({
        y: cause === "text outside the viewport" ? root.clientHeight : bodyTop(root, nextId),
        height: 20,
      })
      return range
    })
    const before = bodyTop(root, nextId)
    expect(before).toBeGreaterThan(0)
    expect(before).toBeLessThan(root.clientHeight)
    act(() => vi.advanceTimersByTime(300))
    if (cause === "keyboard scroll") fireEvent.keyDown(root, { key: "PageUp" })
    if (cause === "recent wheel") fireEvent.wheel(root, { deltaY: -100 })
    if (cause === "held touch") fireEvent.touchStart(root, { touches: [{ clientY: 200 }] })
    if (cause === "focused preview") preview.querySelector<HTMLElement>("[tabindex]")!.focus()
    frame.rerender(React.createElement(PreviewViewport, { height: 320 + delta, expanded: cause !== "explicit collapse" }))
    if (cause === "unmounted preview") frame.unmount()
    scrollFixture.bodyHeights.set(id, 320 + delta)
    resize()
    expect(bodyTop(root, nextId) - before).toBe(expected)
    expect(scrollState.current!.followingTail).toBe(false)
    view.unmount()
  })

  it("windows 250 messages in the DOM with sorted ascending indices and no tail spacer div", () => {
    const messages = makeMessages(250)
    const view = render(React.createElement(MessageList, {
      channelId: "chan-window",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    }))
    resize()

    const root = view.getByTestId(tid.messageScroller)
    const rowsEl = root.querySelector<HTMLElement>("[data-message-rows]")!
    expect(rowsEl.style.position).toBe("relative")
    expect(rowsEl).toHaveClass("mt-auto")
    expect(root.querySelector("[data-message-list-tail]")).toBeNull()

    const tailIndices = mountedIndices(root)
    expect(tailIndices.length).toBeGreaterThan(0)
    expect(tailIndices.length).toBeLessThan(40)
    expect(tailIndices).toEqual([...tailIndices].sort((a, b) => a - b))
    expect(root.querySelector('[data-msg-id="m249"]')).not.toBeNull()
    expect(root.querySelector('[data-msg-id="m0"]')).toBeNull()

    // Scroll to the middle and confirm the mounted window moves while staying bounded and sorted.
    const midTop = Math.floor((root.scrollHeight - root.clientHeight) / 2)
    fireEvent.wheel(root, { deltaY: -400 })
    act(() => root.scrollTo({ top: midTop }))
    runFrames()

    const midIndices = mountedIndices(root)
    expect(midIndices.length).toBeGreaterThan(0)
    expect(midIndices.length).toBeLessThan(40)
    expect(midIndices).toEqual([...midIndices].sort((a, b) => a - b))
    expect(scrollState.current!.belowCount).toBeGreaterThan(50)
    expect(scrollState.current!.belowCount).toBeLessThan(200)
    view.unmount()
  })

  it("bottom-aligns short virtualized lists via mt-auto", () => {
    const view = render(React.createElement(MessageList, {
      channelId: "chan-short",
      channel: "general",
      messages: makeMessages(2),
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    }))
    resize()

    const root = view.getByTestId(tid.messageScroller)
    const rowsEl = root.querySelector<HTMLElement>("[data-message-rows]")!
    expect(root.scrollTop).toBe(0)
    expect(root.scrollHeight).toBe(root.clientHeight)
    expect(rowsEl).toHaveClass("mt-auto")
    expect(rowsEl.getBoundingClientRect().top).toBeGreaterThan(0)
    expect(scrollState.current!.followingTail).toBe(true)
    expect(scrollState.current!.readPositionReady).toBe(true)
    view.unmount()
  })

  it("preserves exact reading anchor across a 30-item prepend in a 250-item list", () => {
    let messages = makeMessages(250, 30)
    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-prepend",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: true,
      onOpenThread: vi.fn(),
    })
    const view = render(renderList())
    resize()

    const root = view.getByTestId(tid.messageScroller)
    const detachedTop = Math.floor((root.scrollHeight - root.clientHeight) * 0.45)
    fireEvent.wheel(root, { deltaY: -400 })
    act(() => root.scrollTo({ top: detachedTop }))
    runFrames()

    expect(scrollState.current!.followingTail).toBe(false)
    const anchorId = firstVisibleMessageId(root)
    const beforeTop = bodyTop(root, anchorId)

    messages = [...makeMessages(30, 0), ...messages]
    view.rerender(renderList())
    resize()

    expect(root.querySelector(`[data-msg-id="${anchorId}"]`)).not.toBeNull()
    expect(Math.abs(bodyTop(root, anchorId) - beforeTop)).toBeLessThanOrEqual(1)
    expect(scrollState.current!.followingTail).toBe(false)
    view.unmount()
  })

  it("never shifts scrollTop when a tall item spanning viewport top grows, but adjusts strictly-above growth via fence", () => {
    scrollFixture.bodyHeights.set("m120", 420)
    const onUserTakeover = vi.fn()
    const messages = makeMessages(250)
    const view = render(React.createElement(MessageList, {
      channelId: "chan-span",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      onUserTakeover,
      onOpenThread: vi.fn(),
    }))
    resize()

    const root = view.getByTestId(tid.messageScroller)
    // Jump directly to m120, then scroll down slightly so m120 spans the viewport top edge.
    act(() => scrollState.current!.jumpTo("m120", "auto"))
    resize()
    const m120TopInContent = root.scrollTop + bodyTop(root, "m120") - root.getBoundingClientRect().top
    fireEvent.wheel(root, { deltaY: -40 })
    act(() => root.scrollTo({ top: m120TopInContent + 120 }))
    runFrames()

    const m120Rect = root.querySelector<HTMLElement>('[data-msg-id="m120"]')!.getBoundingClientRect()
    expect(m120Rect.top).toBeLessThan(0)
    expect(m120Rect.bottom).toBeGreaterThan(0)

    const scrollTopBeforeSpanGrowth = root.scrollTop
    onUserTakeover.mockClear()

    // Grow m120 (spanning viewport top): scrollTop must NOT shift.
    scrollFixture.bodyHeights.set("m120", 620)
    resize()
    expect(Math.abs(root.scrollTop - scrollTopBeforeSpanGrowth)).toBeLessThanOrEqual(1)

    // Grow m118 (strictly above viewport): scrollTop adjusts via fence and keeps m120's top stable without false takeover.
    const m120TopBeforeAboveGrowth = bodyTop(root, "m120")
    const scrollTopBeforeAboveGrowth = root.scrollTop
    expect(root.querySelector('[data-msg-id="m118"]')).not.toBeNull()
    scrollFixture.bodyHeights.set("m118", 240)
    resize()

    expect(root.scrollTop).toBeGreaterThan(scrollTopBeforeAboveGrowth + 100)
    expect(Math.abs(bodyTop(root, "m120") - m120TopBeforeAboveGrowth)).toBeLessThanOrEqual(1)
    expect(onUserTakeover).not.toHaveBeenCalled()
    view.unmount()
  })

  it("converges a 2-phase offscreen jump and fires onScrollTargetConsumed only after the target mounts", () => {
    const messages = makeMessages(250)
    // Vary heights so estimated offset differs from actual mounted coordinates.
    for (let i = 0; i < 40; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 180)
    }
    const onScrollTargetConsumed = vi.fn()
    let targetId: string | null = null
    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-jump",
      channel: "general",
      messages,
      scrollToMessageId: targetId,
      onScrollTargetConsumed,
      positionDataState: "ready",
      targetPositionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    })

    const view = render(renderList())
    resize()
    const root = view.getByTestId(tid.messageScroller)
    expect(root.querySelector('[data-msg-id="m20"]')).toBeNull()

    targetId = "m20"
    view.rerender(renderList())
    // Before rAF convergence, target callback must not have fired prematurely.
    expect(onScrollTargetConsumed).not.toHaveBeenCalled()

    resize()

    expect(onScrollTargetConsumed).toHaveBeenCalledWith("m20")
    const targetEl = root.querySelector<HTMLElement>('[data-msg-id="m20"]')
    expect(targetEl).not.toBeNull()
    const targetRect = targetEl!.getBoundingClientRect()
    const viewport = root.getBoundingClientRect()
    expect(targetRect.bottom).toBeGreaterThan(viewport.top)
    expect(targetRect.top).toBeLessThan(viewport.bottom)
    view.unmount()
  })

  it("reports offscreen viewer last message as above or below in a virtualized list without mounting its DOM row", () => {
    const messagesAbove = makeMessages(250).map((m, i) => (i === 20 ? { ...m, authorId: "viewer" } : m))
    const viewAbove = render(React.createElement(MessageList, {
      channelId: "chan-last-above",
      channel: "general",
      messages: messagesAbove,
      viewerUserId: "viewer",
      positionEntry: {},
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    }))
    resize()

    const rootAbove = viewAbove.getByTestId(tid.messageScroller)
    expect(rootAbove.querySelector('[data-msg-id="m20"]')).toBeNull()
    expect(scrollState.current!.trackedMessageVisibility).toBe("above")
    viewAbove.unmount()

    const messagesBelow = makeMessages(250).map((m, i) => (i === 230 ? { ...m, authorId: "viewer" } : m))
    const viewBelow = render(React.createElement(MessageList, {
      channelId: "chan-last-below",
      channel: "general",
      messages: messagesBelow,
      viewerUserId: "viewer",
      positionEntry: {},
      initialPositionMessageId: "m5",
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    }))
    resize()

    const rootBelow = viewBelow.getByTestId(tid.messageScroller)
    expect(rootBelow.querySelector('[data-msg-id="m230"]')).toBeNull()
    expect(scrollState.current!.trackedMessageVisibility).toBe("below")
    viewBelow.unmount()
  })

  it("shows Jump to my last message only when viewer's latest message is outside the viewport and hides after click", () => {
    const renderWithRail = (channelId: string, messages: Msg[], initialPositionMessageId?: string) => React.createElement(
      ConversationFooterSlotProvider, { reserveAccessorySlot: true },
      React.createElement(MessageList, {
        channelId, channel: "general", messages, viewerUserId: "viewer", positionEntry: {},
        initialPositionMessageId,
        positionDataState: "ready", initialScrollReady: true, onOpenThread: vi.fn(),
      }),
      React.createElement(ConversationFooterShell, null, React.createElement("div", null, "composer")),
    )

    // No viewer message in loaded list -> hidden
    const peerOnly = makeMessages(20)
    const viewNone = render(renderWithRail("chan-last-none", peerOnly))
    resize()
    expect(scrollState.current!.trackedMessageVisibility).toBe("none")
    expect(viewNone.queryByTestId(tid.scrollToMyLastMessage)).toBeNull()
    viewNone.unmount()

    // Viewer's latest message visible inside viewport -> hidden
    const visibleMsgs = makeMessages(20).map((m, i) => (i === 18 ? { ...m, authorId: "viewer" } : m))
    const viewVisible = render(renderWithRail("chan-last-visible", visibleMsgs))
    resize()
    expect(scrollState.current!.trackedMessageVisibility).toBe("visible")
    expect(viewVisible.queryByTestId(tid.scrollToMyLastMessage)).toBeNull()
    viewVisible.unmount()

    // Viewer's latest message scrolled above viewport -> visible with direction="above"; clicking jumps & hides
    const backlogMsgs = makeMessages(25).map((m, i) => (i === 4 ? { ...m, authorId: "viewer" } : m))
    const viewBacklog = render(renderWithRail("chan-last-backlog", backlogMsgs))
    resize()
    expect(scrollState.current!.trackedMessageVisibility).toBe("above")
    const pillAbove = viewBacklog.getByTestId(tid.scrollToMyLastMessage)
    expect(pillAbove).toHaveAttribute("data-direction", "above")
    expect(pillAbove).toHaveAttribute("aria-label", "Jump to my last message")

    fireEvent.click(pillAbove)
    runFrames(8)
    expect(scrollState.current!.trackedMessageVisibility).toBe("visible")
    expect(viewBacklog.queryByTestId(tid.scrollToMyLastMessage)).toBeNull()
    viewBacklog.unmount()

    // Viewer's latest message scrolled below viewport -> visible with direction="below"
    const belowMsgs = makeMessages(25).map((m, i) => (i === 22 ? { ...m, authorId: "viewer" } : m))
    const viewBelow = render(renderWithRail("chan-last-below-pill", belowMsgs, "m1"))
    resize()
    expect(scrollState.current!.trackedMessageVisibility).toBe("below")
    expect(viewBelow.getByTestId(tid.scrollToMyLastMessage)).toHaveAttribute("data-direction", "below")
    viewBelow.unmount()
  })

  it("preserves DOM identity and scroll position during optimistic temp-ID reconciliation", () => {
    const base = makeMessages(60)
    const optimistic: Msg = {
      id: "temp-1",
      type: "chat",
      authorId: "me",
      authorName: "Me",
      content: "Optimistic message",
      clientNonce: "nonce-1",
      createdAt: new Date(1_700_000_999_000).toISOString(),
    }
    let messages = [...base, optimistic]
    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-opt",
      channel: "general",
      viewerUserId: "me",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    })

    const view = render(renderList())
    resize()
    const root = view.getByTestId(tid.messageScroller)
    const beforeWrapper = root.querySelector<HTMLElement>('[data-msg-id="temp-1"]')!.closest("[data-index]")!
    const beforeScrollTop = root.scrollTop

    messages = [
      ...base,
      { ...optimistic, id: "srv-61", seq: 61 },
    ]
    view.rerender(renderList())
    resize()

    const afterBody = root.querySelector<HTMLElement>('[data-msg-id="srv-61"]')
    expect(afterBody).not.toBeNull()
    expect(afterBody!.closest("[data-index]")).toBe(beforeWrapper)
    expect(Math.abs(root.scrollTop - beforeScrollTop)).toBeLessThanOrEqual(1)
    view.unmount()
  })

  it("keeps a message row pinned in rangeExtractor during active text selection when scrolled offscreen", () => {
    const messages = makeMessages(250)
    const view = render(React.createElement(MessageList, {
      channelId: "chan-select-pin",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      onQuote: vi.fn(),
      onOpenThread: vi.fn(),
    }))
    resize()

    const root = view.getByTestId(tid.messageScroller)
    const targetBody = root.querySelector<HTMLElement>('[data-msg-id="m248"]')!
    const textNode = targetBody.querySelector('[data-mock-row="m248"]')!.firstChild!
    expect(textNode).not.toBeNull()

    // Begin selection on m248.
    fireEvent.pointerDown(targetBody)
    const range = document.createRange()
    range.setStart(textNode, 0)
    range.setEnd(textNode, 7)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    act(() => {
      document.dispatchEvent(new Event("selectionchange"))
    })
    fireEvent.pointerUp(window)

    // Scroll all the way to the top so m248 is ~240 rows away from the viewport.
    fireEvent.wheel(root, { deltaY: -1000 })
    act(() => root.scrollTo({ top: 0 }))
    runFrames()

    expect(root.querySelector('[data-msg-id="m0"]')).not.toBeNull()
    expect(root.querySelector('[data-msg-id="m248"]')).not.toBeNull()
    const indices = mountedIndices(root)
    expect(indices).toEqual([...indices].sort((a, b) => a - b))

    // Clear selection: m248 should unmount from the top viewport window.
    act(() => {
      selection.removeAllRanges()
      document.dispatchEvent(new Event("selectionchange"))
    })
    runFrames()
    expect(root.querySelector('[data-msg-id="m248"]')).toBeNull()
    view.unmount()
  })

  it("preserves exact 40px tailOffsetPx when viewport grows and newly exposed overscan rows resize", () => {
    const messages = makeMessages(80)
    const view = render(React.createElement(MessageList, {
      channelId: "chan-tail-40",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    }))
    resize()

    const root = view.getByTestId(tid.messageScroller)
    // Rest exactly 40px above the tail (inside the 40px tail band, still following).
    const maxBefore = root.scrollHeight - root.clientHeight
    act(() => {
      root.scrollTop = maxBefore - 40
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(scrollState.current!.followingTail).toBe(true)
    expect(root.scrollHeight - root.clientHeight - root.scrollTop).toBe(40)

    // Simulate composer clearing (viewport grows) followed by a content-resize from newly measured rows.
    scrollFixture.height = 620
    resize()
    scrollFixture.bodyHeights.set("m68", 160)
    resize()

    expect(scrollState.current!.followingTail).toBe(true)
    expect(Math.abs((root.scrollHeight - root.clientHeight - root.scrollTop) - 40)).toBeLessThanOrEqual(1)
    view.unmount()
  })

  it("keeps retired older viewport-fill suppression intact across duplicate fenced and zero-delta scroll events", async () => {
    let resolveFill!: (result: { status: "retired" }) => void
    const fillCompleted = new Promise<{ status: "retired" }>((resolve) => {
      resolveFill = resolve
    })
    let messages = makeMessages(3, 50)
    let messageWindow = { id: "cached-3" }
    const onLoadOlder = vi.fn()
    const onReadingMessage = vi.fn()
    const onFillHistory = vi.fn(() => ({
      accepted: true as const,
      completed: fillCompleted,
    }))

    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-retired-fill",
      channel: "general",
      messages,
      messageWindow,
      messageNeighborhood: { page: messageWindow, older: true, newer: false },
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: true,
      onFillHistory,
      onLoadOlder,
      onReadingMessage,
      onOpenThread: vi.fn(),
    })

    const view = render(renderList())
    resize()
    expect(onFillHistory).toHaveBeenCalledTimes(1)
    expect(onLoadOlder).not.toHaveBeenCalled()

    // Entry replaces the 3 cached messages with 50 messages and retires the filling older request.
    messages = makeMessages(50, 3)
    messageWindow = { id: "entry-50" }
    await act(async () => {
      resolveFill({ status: "retired" })
      await fillCompleted
    })
    view.rerender(renderList())
    resize()
    runFrames()

    const root = view.getByTestId(tid.messageScroller)
    // Simulate duplicate programmatic / clamp scroll events at the bottom (delta = 0).
    act(() => {
      root.dispatchEvent(new Event("scroll"))
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()

    expect(onLoadOlder).not.toHaveBeenCalled()

    // Real user upward scroll clears retired suppression and retriggers useNeighborhoodPageTrigger automatically,
    // even when layout reconciliation snapshots scrollTop = 0 before the browser's async scroll event fires (delta = 0).
    act(() => {
      fireEvent.wheel(root, { deltaY: -root.scrollHeight })
      root.scrollTop = 0
    })
    resize()
    act(() => {
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("preserves anchor offset below a leading spinner when prepended rows above it measure shorter than estimated", () => {
    let messages = makeMessages(50, 50)
    // Prepended rows immediately above m50 measure shorter (28px) than our 52px grouped estimate.
    for (let i = 40; i < 50; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 20)
    }
    let fetchingOlder = true
    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-prepend-short",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: true,
      isFetchingOlder: fetchingOlder,
      onOpenThread: vi.fn(),
    })

    const view = render(renderList())
    resize()
    const root = view.getByTestId(tid.messageScroller)

    // Scroll to the top edge so m50 sits below the leading loading spinner (viewportOffset > 0).
    fireEvent.wheel(root, { deltaY: -1000 })
    act(() => root.scrollTo({ top: 0 }))
    resize()

    const beforeOffset = bodyTop(root, "m50") - root.getBoundingClientRect().top
    expect(beforeOffset).toBeGreaterThan(40)

    // Prepend 50 older messages and clear isFetchingOlder.
    messages = [...makeMessages(50, 0), ...messages]
    fetchingOlder = false
    view.rerender(renderList())
    resize()

    const afterOffset = bodyTop(root, "m50") - root.getBoundingClientRect().top
    expect(Math.abs(afterOffset - beforeOffset)).toBeLessThanOrEqual(1)
    view.unmount()
  })

  function expectMountedRowsNonOverlapping(root: HTMLElement, minVisibleRows = 2) {
    const rowsEl = root.querySelector<HTMLElement>("[data-message-rows]")!
    const rows = Array.from(rowsEl.children)
      .filter((child): child is HTMLElement => child instanceof HTMLElement && child.hasAttribute("data-index"))
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
      .map((el) => ({
        index: Number(el.dataset.index),
        rect: el.getBoundingClientRect(),
      }))
      .filter((row) => row.rect.height > 0)
    expect(rows.length).toBeGreaterThanOrEqual(minVisibleRows)
    for (let i = 1; i < rows.length; i += 1) {
      const prev = rows[i - 1]!
      const next = rows[i]!
      expect(
        next.rect.top,
        `row ${next.index} (top=${next.rect.top}) overlapped row ${prev.index} (bottom=${prev.rect.bottom})`,
      ).toBeGreaterThanOrEqual(prev.rect.bottom - 1)
    }
    return rows
  }

  it("re-measures connected rows without overlap across width resize (900 -> 820px) and split-view toggle (1200 -> 720 -> 1200px)", () => {
    const scopeKey = JSON.stringify([null, "chan-resize-overlap", null])
    scrollFixture.width = 900
    scrollFixture.height = 900
    scrollFixture.firstPrefix = 220
    const messages = makeMessages(12)
    for (let i = 0; i < messages.length; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 110 + (i % 4) * 35)
    }

    const view = render(React.createElement(MessageList, {
      channelId: "chan-resize-overlap",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: false,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
    }))
    resize()

    const root = view.getByTestId(tid.messageScroller)
    expectMountedRowsNonOverlapping(root, 12)

    // Narrow 900 -> 820px WITHOUT changing row heights (row ResizeObserver stays silent):
    // connected mounted nodes must still be re-measured after virtualizer.measure() invalidation.
    scrollFixture.width = 820
    resize()
    expectMountedRowsNonOverlapping(root, 12)
    expect(getCachedItemSize(scopeKey, "msg:id:m0", 820)).toBe(126)

    // Simulate desktop split-view toggle: narrow 820 -> split 720 (taller wrapped rows) -> wide 1200.
    scrollFixture.width = 720
    for (let i = 0; i < messages.length; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 150 + (i % 4) * 45)
    }
    resize()
    expectMountedRowsNonOverlapping(root, 12)
    expect(getCachedItemSize(scopeKey, "msg:id:m1", 720)).toBe(207)

    scrollFixture.width = 1200
    for (let i = 0; i < messages.length; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 100 + (i % 4) * 30)
    }
    resize()
    expectMountedRowsNonOverlapping(root, 12)
    view.unmount()
  })

  it("never caches offsetHeight === 0 fallbacks while hidden and re-measures connected rows on hidden -> visible restore", () => {
    const scopeKey = JSON.stringify([null, "chan-hidden-restore", null])
    let paneHidden = true
    scrollFixture.width = 0
    scrollFixture.height = 0
    scrollFixture.firstPrefix = 240
    const messages = makeMessages(5)
    for (let i = 0; i < messages.length; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 128 + (i % 3) * 36)
    }

    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (paneHidden) return 0
      return this.getAttribute("data-testid") === tid.messageScroller ? scrollFixture.height : this.clientHeight
    })

    const view = render(React.createElement(MessageList, {
      channelId: "chan-hidden-restore",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: false,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
    }))
    resize()

    // While hidden (0px), estimate fallbacks must NOT be written into heightCache.
    expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBeUndefined()
    expect(getCachedItemSize(scopeKey, "msg:id:m0", 640)).toBeUndefined()
    expect(getCachedItemSize(scopeKey, "rail:leading", 390)).toBeUndefined()
    expect(getCachedItemSize(scopeKey, "msg:id:m0", 390)).toBeUndefined()

    // Reveal pane at mobile 390x760: hero (240px) must not overlap Today divider or messages.
    paneHidden = false
    scrollFixture.width = 390
    scrollFixture.height = 760
    resize()

    const root = view.getByTestId(tid.messageScroller)
    const revealedRows = expectMountedRowsNonOverlapping(root, 7)
    expect(revealedRows[0]!.rect.height).toBe(240)
    expect(revealedRows[1]!.rect.top).toBeGreaterThanOrEqual(revealedRows[0]!.rect.bottom - 1)
    expect(getCachedItemSize(scopeKey, "rail:leading", 390)).toBe(240)
    expect(getCachedItemSize(scopeKey, "msg:id:m0", 390)).toBe(144)

    // Hide again (0px) and restore at the exact same width bucket (390px) with taller heights.
    paneHidden = true
    scrollFixture.width = 0
    scrollFixture.height = 0
    resize()

    scrollFixture.firstPrefix = 264
    scrollFixture.bodyHeights.set("m0", 172)
    paneHidden = false
    scrollFixture.width = 390
    scrollFixture.height = 760
    resize()

    const restoredRows = expectMountedRowsNonOverlapping(root, 7)
    expect(restoredRows[0]!.rect.height).toBe(264)
    expect(restoredRows[1]!.rect.top).toBeGreaterThanOrEqual(restoredRows[0]!.rect.bottom - 1)
    expect(getCachedItemSize(scopeKey, "rail:leading", 390)).toBe(264)
    expect(getCachedItemSize(scopeKey, "msg:id:m0", 390)).toBe(188)
    view.unmount()
  })

  it("positions virtual rows via style.top without translate3d so sticky descendants compute against scrolled layout bounds", () => {
    const messages = makeMessages(80)
    const view = render(React.createElement(MessageList, {
      channelId: "chan-position-mode",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    }))
    resize()

    const root = view.getByTestId(tid.messageScroller)
    fireEvent.wheel(root, { deltaY: -400 })
    act(() => root.scrollTo({ top: 1200 }))
    runFrames()

    expect(root.scrollTop).toBeGreaterThan(500)
    const mountedRows = Array.from(root.querySelectorAll<HTMLElement>(".message-virtual-row"))
    expect(mountedRows.length).toBeGreaterThan(0)
    let positiveTopCount = 0
    for (const row of mountedRows) {
      expect(row.classList.contains("top-0")).toBe(false)
      expect(row.style.transform).toBe("")
      expect(row.style.top).toMatch(/^\d+(?:\.\d+)?px$/)
      if (Number.parseFloat(row.style.top) > 500) {
        positiveTopCount += 1
      }
    }
    expect(positiveTopCount).toBeGreaterThan(0)
    view.unmount()
  })

  it("does not snap back to a stale pre-scroll anchor when ResizeObserver or live append runs before bookkeeping rAF", () => {
    for (let i = 0; i < 250; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 240)
    }
    const onReadingMessage = vi.fn()
    let messages = makeMessages(250)
    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-fast-desktop-scroll",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      onReadingMessage,
      onOpenThread: vi.fn(),
    })
    const view = render(renderList())
    resize()

    const root = view.getByTestId(tid.messageScroller)
    // Detach near tail so detached anchor settles near m247.
    fireEvent.wheel(root, { deltaY: -200 })
    act(() => root.scrollTo({ top: root.scrollTop - 200 }))
    runFrames()
    onReadingMessage.mockClear()

    // Fast desktop wheel scroll upward across dozens of messages.
    const intendedTop = Math.max(0, root.scrollTop - 5000)
    fireEvent.wheel(root, { deltaY: -1200 })
    act(() => {
      root.scrollTop = intendedTop
      root.dispatchEvent(new Event("scroll"))
    })
    const msgAfterScroll = messageAtViewportTop(root)
    const msgTopAfterScroll = bodyTop(root, msgAfterScroll)

    resizeMeasureBeforeScroll(0)
    expect(firstVisibleMessageId(root)).toBe(msgAfterScroll)
    expect(Math.abs(bodyTop(root, msgAfterScroll) - msgTopAfterScroll)).toBeLessThanOrEqual(1)

    const nextIntendedTop = Math.max(0, root.scrollTop - 3000)
    fireEvent.wheel(root, { deltaY: -900 })
    act(() => {
      root.scrollTop = nextIntendedTop
      root.dispatchEvent(new Event("scroll"))
    })
    const topAfterSecondScroll = root.scrollTop
    const msgAfterSecondScroll = messageAtViewportTop(root)
    const msgTopAfterSecondScroll = bodyTop(root, msgAfterSecondScroll)
    messages = [...messages, makeMessage(250)]
    view.rerender(renderList())
    expect(Math.abs(root.scrollTop - topAfterSecondScroll)).toBeLessThanOrEqual(1)
    expect(Math.abs(bodyTop(root, msgAfterSecondScroll) - msgTopAfterSecondScroll)).toBeLessThanOrEqual(1)

    runFrames()
    expect(onReadingMessage).toHaveBeenCalledWith(firstVisibleMessageId(root))
    view.unmount()
  })

  it("preserves the newly scrolled-to message when an older page prepends before bookkeeping rAF", () => {
    for (let i = 0; i < 280; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 180)
    }
    let messages = makeMessages(250, 30)
    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-scroll-prepend-race",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: true,
      onOpenThread: vi.fn(),
    })
    const view = render(renderList())
    resize()

    const root = view.getByTestId(tid.messageScroller)
    const midTop = Math.floor((root.scrollHeight - root.clientHeight) * 0.4)
    fireEvent.wheel(root, { deltaY: -400 })
    act(() => root.scrollTo({ top: midTop }))
    runFrames()

    const intendedTop = Math.max(0, root.scrollTop - 3000)
    fireEvent.wheel(root, { deltaY: -1000 })
    act(() => {
      root.scrollTop = intendedTop
      root.dispatchEvent(new Event("scroll"))
    })
    const scrolledToId = messageAtViewportTop(root)
    const scrolledToTop = bodyTop(root, scrolledToId)

    messages = [...makeMessages(30, 0), ...messages]
    view.rerender(renderList())
    resize()

    expect(root.querySelector(`[data-msg-id="${scrolledToId}"]`)).not.toBeNull()
    expect(firstVisibleMessageId(root)).toBe(scrolledToId)
    expect(Math.abs(bodyTop(root, scrolledToId) - scrolledToTop)).toBeLessThanOrEqual(2)
    view.unmount()
  })

  it("preserves the newly scrolled-to message when an off-screen leading row reveals before bookkeeping rAF", () => {
    for (let i = 0; i < 50; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 140)
    }
    const messages = makeMessages(50)
    let hasMore = true
    let historyStartKnown = false
    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-scroll-leading-reveal-race",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore,
      historyStartKnown,
      onOpenThread: vi.fn(),
    })
    const view = render(renderList())
    resize()

    const root = view.getByTestId(tid.messageScroller)
    const intendedTop = Math.max(0, root.scrollTop - 240)
    fireEvent.wheel(root, { deltaY: -240 })
    act(() => {
      root.scrollTop = intendedTop
      root.dispatchEvent(new Event("scroll"))
    })
    const scrolledToId = messageAtViewportTop(root)
    const scrolledToTop = bodyTop(root, scrolledToId)

    hasMore = false
    historyStartKnown = true
    view.rerender(renderList())
    resize()

    expect(root.querySelector(`[data-msg-id="${scrolledToId}"]`)).not.toBeNull()
    expect(Math.abs(bodyTop(root, scrolledToId) - scrolledToTop)).toBeLessThanOrEqual(1)
    view.unmount()
  })

  it("anchors measureElement size adjustments to live root.scrollTop when virtualizer scrollOffset lags", () => {
    for (let i = 0; i < 250; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 100)
    }
    let messages = makeMessages(250)
    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-lagging-virtualizer-offset",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    })
    const view = render(renderList())
    resize()

    const root = view.getByTestId(tid.messageScroller)
    const midTop = Math.floor((root.scrollHeight - root.clientHeight) * 0.5)
    fireEvent.wheel(root, { deltaY: -400 })
    act(() => root.scrollTo({ top: midTop }))
    resize()
    resize()
    const settledMidTop = root.scrollTop

    const roughMovedTop = Math.min(root.scrollHeight - root.clientHeight, settledMidTop + 2500)
    act(() => root.scrollTo({ top: roughMovedTop }))
    resize()
    resize()
    resize()
    const movedTop = root.scrollTop
    fireEvent.wheel(root, { deltaY: -400 })
    act(() => root.scrollTo({ top: settledMidTop }))
    resize()
    resize()
    expect(Math.abs(root.scrollTop - settledMidTop)).toBeLessThanOrEqual(2)

    // Advance live root.scrollTop before virtualizer receives a scroll event,
    // then grow a mounted row strictly above the viewport on an items update.
    root.scrollTop = movedTop
    const rowsEl = root.querySelector<HTMLElement>("[data-message-rows]")!
    const grownId = rowsEl.querySelector<HTMLElement>("[data-msg-id]")!.dataset.msgId!
    scrollFixture.bodyHeights.set(grownId, 180)
    messages = messages.map((m) => (m.id === grownId ? { ...m, content: `${m.content} expanded` } : m))
    view.rerender(renderList())

    // Must adjust relative to live movedTop (+80), never teleport back near settledMidTop (+80).
    expect(Math.abs(root.scrollTop - (movedTop + 80))).toBeLessThanOrEqual(1)
    view.unmount()
  })

  it("detaches instead of snapping back to bottom when upward scrollTo(0) races with row measurement in following mode", () => {
    for (let i = 0; i < 80; i += 1) {
      scrollFixture.bodyHeights.set(`m${i}`, 180 + (i % 5) * 35)
    }
    const messages = makeMessages(80)
    const view = render(React.createElement(MessageList, {
      channelId: "chan-following-upward-jump",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
    }))
    resize()

    const root = view.getByTestId(tid.messageScroller)
    expect(scrollState.current!.followingTail).toBe(true)
    expect(root.scrollHeight - root.clientHeight - root.scrollTop).toBeLessThanOrEqual(1)

    scrollFixture.bodyHeights.set("m79", 360)
    act(() => {
      root.scrollTo({ top: 0, behavior: "auto" })
    })
    resizeMeasureBeforeScroll(0)
    resize()

    expect(scrollState.current!.followingTail).toBe(false)
    expect(root.scrollTop).toBeLessThanOrEqual(1)
    expect(firstVisibleMessageId(root)).toBe("m0")
    view.unmount()
  })

  it("skips redundant syncLayout DOM reads on unchanged following rerenders and isolates embedded height scopes", () => {
    const messages = makeMessages(40)
    const renderList = (embedded = false, extraMessages = messages) => React.createElement(MessageList, {
      channelId: "chan-sync-noop",
      channel: "general",
      viewerUserId: "u1",
      messages: extraMessages,
      positionDataState: "ready",
      initialScrollReady: true,
      onOpenThread: vi.fn(),
      embedded,
    })

    const view = render(renderList(false))
    resize()
    const root = view.getByTestId(tid.messageScroller)
    const originalClientHeight = Object.getOwnPropertyDescriptor(root, "clientHeight")
      ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(root), "clientHeight")
    let clientHeightReads = 0
    Object.defineProperty(root, "clientHeight", {
      configurable: true,
      get() {
        clientHeightReads += 1
        return originalClientHeight?.get ? Number(originalClientHeight.get.call(this)) : 600
      },
    })

    clientHeightReads = 0
    // Re-render with a new array reference but identical items and virtualizer totalSize.
    view.rerender(renderList(false, [...messages]))
    expect(clientHeightReads).toBe(0)

    // Appending a new message must still reconcile scroll to the new tail.
    const extended = [...messages, {
      id: "m40",
      type: "chat" as const,
      seq: 41,
      authorId: "u1",
      authorName: "Alice",
      content: "Appended message",
      createdAt: new Date(1_700_000_000_000 + 40 * 1000).toISOString(),
    }]
    view.rerender(renderList(false, extended))
    expect(clientHeightReads).toBeGreaterThan(0)

    // Embedded split-view render should mount cleanly without colliding with full-width cache scope.
    const embeddedView = render(renderList(true, extended))
    resize()
    expect(embeddedView.getAllByTestId(tid.messageScroller).length).toBeGreaterThan(0)
    embeddedView.unmount()
    view.unmount()
  })

  it("clears retired olderFillRetired deadlock on a non-scrollable settled window and reveals top welcome hero", async () => {
    let resolveFill!: (result: { status: "retired" }) => void
    const fillCompleted = new Promise<{ status: "retired" }>((resolve) => {
      resolveFill = resolve
    })
    let messages = makeMessages(2, 10)
    let messageWindow = { id: "cached-2" }
    let historyStartKnown = false
    let hasMore = true
    let fillAvailable = true
    const onLoadOlder = vi.fn(() => {
      messages = [...makeMessages(2, 8), ...messages]
      messageWindow = { id: "settled-4" }
      historyStartKnown = true
      hasMore = false
      return { accepted: true as const, completed: Promise.resolve({ status: "success" as const, window: messageWindow }) }
    })
    const onFillHistory = vi.fn(() => ({
      accepted: true as const,
      completed: fillCompleted,
    }))

    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-retired-short",
      channel: "short-hero",
      messages,
      messageWindow,
      messageNeighborhood: {
        page: messageWindow,
        older: hasMore,
        newer: false,
        olderCursor: hasMore ? "cursor-older" : null,
        newerCursor: null,
      },
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore,
      historyStartKnown,
      onFillHistory: fillAvailable ? onFillHistory : undefined,
      onLoadOlder,
      onOpenThread: vi.fn(),
    })

    const view = render(renderList())
    resize()
    expect(onFillHistory).toHaveBeenCalledTimes(1)

    // Initial underfill returns retired while the settled window is still under 1 screen (non-scrollable) and fillHistory is unavailable.
    fillAvailable = false
    messageWindow = { id: "entry-still-short" }
    await act(async () => {
      resolveFill({ status: "retired" })
      await fillCompleted
    })
    view.rerender(renderList())
    resize()
    runFrames()

    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    view.rerender(renderList())
    resize()
    expect(view.getByText(/Beginning of the channel/)).toBeInTheDocument()
    view.unmount()
  })

  it("reports bottom visible message and triggers newer load at physical bottom even when a tall row spans viewport top", () => {
    const messages = makeMessages(30, 1)
    // Make m25 very tall (700px > 500px viewport) so at physical bottom the viewport top rests on m25 while m29 sits at bottom.
    scrollFixture.bodyHeights.set("m25", 700)
    scrollFixture.bodyHeights.set("m26", 40)
    scrollFixture.bodyHeights.set("m27", 40)
    scrollFixture.bodyHeights.set("m28", 40)
    scrollFixture.bodyHeights.set("m29", 40)

    const onReadingRange = vi.fn()
    const onLoadNewer = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<never>(() => {}),
    }))
    const windowObj = { id: "evicted-window" }
    const view = render(React.createElement(MessageList, {
      channelId: "chan-tall-bottom-newer",
      channel: "general",
      messages,
      messageWindow: windowObj,
      initialPositionMessageId: "m1",
      messageNeighborhood: {
        page: windowObj,
        older: false,
        newer: false,
        olderCursor: null,
        newerCursor: "newer-cursor-1",
      },
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: false,
      hasMoreNewer: true,
      onLoadNewer,
      onReadingRange,
      onOpenThread: vi.fn(),
    }))
    resize()
    const root = view.getByTestId(tid.messageScroller)
    // Mounted near top (m1), far from bottom -> newer has not triggered yet.
    expect(onLoadNewer).not.toHaveBeenCalled()
    onReadingRange.mockClear()

    act(() => {
      fireEvent.wheel(root, { deltaY: 4000 })
      root.scrollTop = root.scrollHeight - root.clientHeight
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    // Re-settle at physical bottom once the tall m25 row mounts and expands scrollHeight.
    act(() => {
      root.scrollTop = root.scrollHeight - root.clientHeight
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()

    expect(onLoadNewer).toHaveBeenCalledTimes(1)
    expect(onReadingRange).toHaveBeenLastCalledWith("m25", "m30")
    view.unmount()
  })

  it("updates detached belowCount on pure tail append via virtualizer fast-path without forced root getBoundingClientRect", () => {
    let messages = makeMessages(60, 1)
    const renderList = () => React.createElement(MessageList, {
      channelId: "chan-detached-tail-fastpath",
      channel: "general",
      messages,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: false,
      onOpenThread: vi.fn(),
    })

    const view = render(renderList())
    resize()
    const root = view.getByTestId(tid.messageScroller)

    // Detach mid-list and allow scroll bookkeeping to settle.
    act(() => {
      fireEvent.wheel(root, { deltaY: -800 })
      root.scrollTop = Math.max(0, Math.floor((root.scrollHeight - root.clientHeight) / 2))
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(scrollState.current!.followingTail).toBe(false)
    const beforeCount = scrollState.current!.belowCount
    expect(beforeCount).toBeGreaterThan(0)

    const rootRectSpy = vi.spyOn(root, "getBoundingClientRect")
    rootRectSpy.mockClear()

    // Pure tail append while detached -> belowCount increments cleanly without forced layout on root.
    messages = [...messages, ...makeMessages(1, 61)]
    view.rerender(renderList())

    expect(scrollState.current!.belowCount).toBe(beforeCount + 1)
    expect(rootRectSpy).not.toHaveBeenCalled()
    rootRectSpy.mockRestore()
    view.unmount()
  })

  it("keeps clicked MessageChainFoldRow pixel-locked on expand, collapse, and simultaneous above-viewport accordion collapse, and re-attaches to following at tail", () => {
    const at = (sec: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, 0) + sec * 1000).toISOString()
    const messages: Msg[] = [
      // Leading replyTo chain A (off-window opener + 5 folded replies a1..a5 + conclusion a6)
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `a${i + 1}`,
        type: "chat" as const,
        seq: i + 1,
        authorId: "member-a",
        authorName: "Alex",
        replyTo: { id: i === 0 ? "a0-off-window" : `a${i}`, authorId: i === 0 ? "human-gus" : "member-a", authorName: i === 0 ? "Viewer" : "Alex", text: `Chain A step ${i}` },
        content: `Chain A step ${i + 1}`,
        createdAt: at(i * 10),
      })),
      // Viewer spacer messages so Chain A sits above the viewport when viewing Chain B
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `h${i + 1}`,
        type: "chat" as const,
        seq: 8 + i,
        authorId: "human-gus",
        authorName: "Viewer",
        content: `Spacer message ${i + 1}`,
        createdAt: at(100 + i * 10),
      })),
      // ReplyTo chain B near the bottom (opener b0 + 6 folded replies b1..b6 + conclusion b7)
      {
        id: "b0",
        type: "chat" as const,
        seq: 18,
        authorId: "human-gus",
        authorName: "Viewer",
        content: "Chain B opener",
        createdAt: at(290),
      },
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `b${i + 1}`,
        type: "chat" as const,
        seq: 19 + i,
        authorId: "member-a",
        authorName: "Alex",
        replyTo: { id: i === 0 ? "b0" : `b${i}`, authorId: i === 0 ? "human-gus" : "member-a", authorName: i === 0 ? "Viewer" : "Alex", text: `Chain B step ${i}` },
        content: `Chain B step ${i + 1}`,
        createdAt: at(300 + i * 10),
      })),
    ]

    const view = render(React.createElement(MessageList, {
      channelId: "chan-fold-anchor-stability",
      channel: "general",
      messages,
      viewerUserId: "human-gus",
      foldMessageChains: true,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: false,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
    }))
    resize()
    const root = view.getByTestId(tid.messageScroller)
    const getFoldRow = (groupId: string) =>
      root.querySelector<HTMLElement>(`[data-message-row-key="message-chain-fold:${groupId}"]`)
    const viewportOffsetOf = (el: HTMLElement) => el.getBoundingClientRect().top - root.getBoundingClientRect().top

    // 1. Start in following mode at bottom -> click Chain B fold pill to expand.
    // The clicked Chain B pill MUST stay pixel-locked instead of being yanked off-screen by maxScroll!
    expect(scrollState.current!.followingTail).toBe(true)
    const foldBBeforeExpand = getFoldRow("b1")!
    expect(foldBBeforeExpand).not.toBeNull()
    const foldBOffsetBeforeExpand = viewportOffsetOf(foldBBeforeExpand)
    const foldBButton = foldBBeforeExpand.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!

    act(() => { fireEvent.click(foldBButton) })
    runFrames()
    const foldBAfterExpand = getFoldRow("b1")!
    expect(Math.abs(viewportOffsetOf(foldBAfterExpand) - foldBOffsetBeforeExpand)).toBeLessThanOrEqual(1)
    expect(scrollState.current!.followingTail).toBe(false)

    // Collapsing Chain B back returns smoothly to tail and re-attaches following mode.
    act(() => {
      fireEvent.click(foldBAfterExpand.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!)
    })
    runFrames()
    expect(scrollState.current!.followingTail).toBe(true)

    // 2. Scroll up to top (detached), expand Chain A (above), then scroll down to Chain B
    // and click Chain B -> single-open accordion collapses Chain A above while expanding Chain B!
    // Chain B's clicked pill MUST stay pixel-locked (0px drift)!
    act(() => {
      fireEvent.wheel(root, { deltaY: -2000 })
      root.scrollTop = 0
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    const foldA = getFoldRow("a1")!
    expect(foldA).not.toBeNull()
    act(() => {
      fireEvent.click(foldA.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!)
    })
    runFrames()

    // Scroll down so Chain B's fold pill sits near the top of the viewport (detached, Chain A above is open).
    act(() => {
      root.scrollTop = Math.max(0, root.scrollHeight - root.clientHeight - 160)
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    const foldBDetachedBefore = getFoldRow("b1")!
    expect(foldBDetachedBefore).not.toBeNull()
    const foldBDetachedOffset = viewportOffsetOf(foldBDetachedBefore)

    act(() => {
      fireEvent.click(foldBDetachedBefore.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!)
    })
    runFrames()
    const foldBDetachedAfter = getFoldRow("b1")!
    expect(Math.abs(viewportOffsetOf(foldBDetachedAfter) - foldBDetachedOffset)).toBeLessThanOrEqual(1)

    // 3. P2-1(a): Native scrollbar upward drag (scrollTop decrease without wheel/key) clears reattachFoldRowKey,
    // so collapsing the fold back does NOT unexpectedly re-attach to followingTail!
    act(() => { scrollState.current!.scrollToBottom() })
    runFrames()
    expect(scrollState.current!.followingTail).toBe(true)
    // Collapse Chain B first if still expanded, then re-expand from followingTail.
    const ensureCollapsedB = getFoldRow("b1")!
    if (ensureCollapsedB.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!.getAttribute("aria-expanded") === "true") {
      act(() => { fireEvent.click(ensureCollapsedB.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!) })
      runFrames()
    }
    expect(scrollState.current!.followingTail).toBe(true)
    act(() => { fireEvent.click(getFoldRow("b1")!.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!) })
    runFrames()
    expect(scrollState.current!.followingTail).toBe(false)
    // Simulate native scrollbar drag upward (delta < -0.5 with no wheel/keydown/touch).
    act(() => {
      root.scrollTop = Math.max(0, root.scrollTop - 10)
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    // Collapse Chain B back -> even near tail, reattachFoldRowKey was cleared so followingTail stays false.
    act(() => { fireEvent.click(getFoldRow("b1")!.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!) })
    runFrames()
    expect(scrollState.current!.followingTail).toBe(false)

    // 4. P2-1(b): Expanding Fold B from following, then switching accordion to Fold A clears reattachFoldRowKey!
    act(() => { scrollState.current!.scrollToBottom() })
    runFrames()
    expect(scrollState.current!.followingTail).toBe(true)
    act(() => { fireEvent.click(getFoldRow("b1")!.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!) })
    runFrames()
    expect(scrollState.current!.followingTail).toBe(false)
    // Pin a different fold row key (simulating accordion switch without an upward scroll in between).
    act(() => { scrollState.current!.pinFoldRowAnchor("message-chain-fold:a1") })
    // Collapse Chain B back -> reattachFoldRowKey was cleared by switching to a1, so followingTail stays false.
    act(() => { fireEvent.click(getFoldRow("b1")!.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!) })
    runFrames()
    expect(scrollState.current!.followingTail).toBe(false)

    // 5. Alli P2: getPrependPinKey returns null for leading-chain fold transitions (not treated as older-page prepend).
    expect(
      scrollState.current!.scrollBridgeControl.getPrependPinKey(true, "msg:id:a1", [
        {
          kind: "message_chain_fold",
          key: "message-chain-fold:a1",
          groupId: "a1",
          count: 5,
          expanded: true,
          memberIds: ["a1", "a2", "a3", "a4", "a5"],
          hiddenMessageIds: ["a1", "a2", "a3", "a4", "a5"],
          participants: [{ id: "bot-alli", name: "Alli" }],
        },
        ...messages.slice(0, 6).map((m) => ({ kind: "message" as const, key: `msg:id:${m.id}`, m: { ...m, grouped: false } })),
      ]),
    ).toBeNull()

    // 6. Initial-estimate resolution on a fold-straddling item adjusts scrollTop, whereas already-measured fold-straddling resizes do not.
    act(() => {
      root.scrollTop = Math.max(0, root.scrollTop - 40)
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    const straddling = { index: 1, key: "msg:id:straddle", start: root.scrollTop - 120, end: root.scrollTop + 60, size: 180, lane: 0 }
    expect(scrollState.current!.scrollBridgeControl.shouldAdjustScrollPositionOnItemSizeChange(straddling, -66, root.scrollTop, false)).toBe(false)
    expect(scrollState.current!.scrollBridgeControl.shouldAdjustScrollPositionOnItemSizeChange(straddling, -66, root.scrollTop, true)).toBe(true)

    const anchorToDrop = firstVisibleMessageId(root)
    const beforeDropTop = root.scrollTop
    const prependedWithDrop: Msg[] = [
      { id: "pre-1", type: "chat", seq: 0, authorId: "human-gus", authorName: "Gus", content: "Older 1", createdAt: at(-20) },
      { id: "pre-2", type: "chat", seq: 0, authorId: "human-gus", authorName: "Gus", content: "Older 2", createdAt: at(-10) },
      ...messages.filter((m) => m.id !== anchorToDrop),
    ]
    view.rerender(React.createElement(MessageList, {
      channelId: "chan-fold-anchor-stability",
      channel: "general",
      messages: prependedWithDrop,
      viewerUserId: "human-gus",
      foldMessageChains: true,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: false,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
    }))
    expect(root.scrollTop).toBeGreaterThan(beforeDropTop)

    view.rerender(React.createElement(MessageList, {
      channelId: "chan-fold-anchor-stability-2",
      channel: "other",
      messages,
      viewerUserId: "human-gus",
      foldMessageChains: true,
      positionDataState: "ready",
      initialScrollReady: true,
      hasMore: false,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
    }))
    runFrames()
    expect(scrollState.current!.followingTail).toBe(true)

    // 7. A5 + R1 P1-1: clicking a fold pill while a smooth jump is in flight halts native smooth scroll (instant scrollTo),
    // holds 0px drift, cancels target intent, and never leaves readPositionReady wedged at false.
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(createMatchMediaMock(false))
    const scrollToCalls: Array<{ top?: number; behavior?: ScrollBehavior }> = []
    const originalScrollTo = HTMLElement.prototype.scrollTo
    const scrollToSpy = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, arg?: ScrollToOptions | number) {
      if (typeof arg === "object" && arg !== null) {
        scrollToCalls.push({ top: arg.top, behavior: arg.behavior })
        if (arg.behavior === "smooth") return
      }
      return Reflect.apply(originalScrollTo, this, [arg])
    })
    try {
      const onScrollTargetCancelled = vi.fn()
      view.rerender(React.createElement(MessageList, {
        channelId: "chan-fold-anchor-stability-2",
        channel: "other",
        messages,
        viewerUserId: "human-gus",
        foldMessageChains: true,
        positionDataState: "ready",
        initialScrollReady: true,
        hasMore: false,
        historyStartKnown: true,
        onOpenThread: vi.fn(),
        onScrollTargetCancelled,
      }))
      runFrames()
      scrollToCalls.length = 0
      act(() => { scrollState.current!.jumpTo("h1", "smooth") })
      expect(scrollToCalls.some((call) => call.behavior === "smooth")).toBe(true)
      scrollToCalls.length = 0
      const foldDuringJump = getFoldRow("b1")!
      expect(foldDuringJump).not.toBeNull()
      const offsetDuringJump = viewportOffsetOf(foldDuringJump)
      act(() => {
        fireEvent.click(foldDuringJump.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!)
      })
      runFrames()
      const foldAfterJumpCancel = getFoldRow("b1")!
      expect(Math.abs(viewportOffsetOf(foldAfterJumpCancel) - offsetDuringJump)).toBeLessThanOrEqual(1)
      expect(scrollToCalls.some((call) => call.behavior === "instant")).toBe(true)
      expect(scrollState.current!.followingTail).toBe(false)
      expect(scrollState.current!.readPositionReady).toBe(true)

      // Also verify clicking a fold pill during a channel-switch scrollToMessageId jump (before readReady settles)
      // cancels the target intent and unlocks readPositionReady instead of wedging it at false.
      scrollToCalls.length = 0
      view.rerender(React.createElement(MessageList, {
        channelId: "chan-fold-anchor-stability-3",
        channel: "third",
        messages,
        viewerUserId: "human-gus",
        foldMessageChains: true,
        positionDataState: "ready",
        initialScrollReady: true,
        hasMore: false,
        historyStartKnown: true,
        scrollToMessageId: "h1",
        onOpenThread: vi.fn(),
        onScrollTargetCancelled,
      }))
      const foldDuringTargetJump = getFoldRow("b1") ?? getFoldRow("a1")
      if (foldDuringTargetJump) {
        act(() => {
          fireEvent.click(foldDuringTargetJump.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!)
        })
        runFrames()
        expect(scrollState.current!.readPositionReady).toBe(true)
        expect(scrollState.current!.followingTail).toBe(false)
      }
    } finally {
      scrollToSpy.mockRestore()
      matchMediaSpy.mockRestore()
    }

    view.unmount()
  })
})
