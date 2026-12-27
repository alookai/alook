import React from "react"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { installMessageScrollFixture, restoreMessageScrollFixture, resize, runFrames, scrollFixture } from "@/test/message-scroll-fixture"
import type { MessageRequestResult } from "@/lib/community/messages/message-position"
import { tid } from "@/lib/community/testids"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "../composer/conversation-footer-shell"
import { MessageList } from "./message-list"

const anchorState = vi.hoisted(() => ({
  current: null as ReturnType<typeof import("@/hooks/community/use-conversation-scroll").useConversationScroll> | null,
}))

vi.mock("@/hooks/community/use-conversation-scroll", async importOriginal => {
  const original = await importOriginal<typeof import("@/hooks/community/use-conversation-scroll")>()
  return { ...original, useConversationScroll: (input: Parameters<typeof original.useConversationScroll>[0]) => {
    const anchor = original.useConversationScroll(input)
    anchorState.current = anchor
    return anchor
  } }
})
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("../message-row", () => ({ MessageRow: () => React.createElement("div") }))
vi.mock("@/components/ui/number-ticker", () => ({ NumberTicker: ({ value }: { value: number }) => React.createElement("span", null, value) }))

beforeEach(() => { installMessageScrollFixture() })
afterEach(restoreMessageScrollFixture)

function message(index: number) {
  return { id: `m${index}`, type: "chat" as const, authorId: "alice", authorName: "Alice", content: "Message", createdAt: new Date(index * 1000).toISOString() }
}

function visibleMessage(root: HTMLElement) {
  const viewport = root.getBoundingClientRect()
  return Array.from(root.querySelectorAll<HTMLElement>("[data-msg-id]")).find(body => {
    const rect = body.getBoundingClientRect()
    return rect.bottom > viewport.top + 1 && rect.top < viewport.bottom - 1
  })
}

function messageOffset(root: HTMLElement, id: string) {
  const body = Array.from(root.querySelectorAll<HTMLElement>("[data-msg-id]")).find(node => node.dataset.msgId === id)
  return body ? body.getBoundingClientRect().top - root.getBoundingClientRect().top : null
}

describe("MessageList continuous input through an accepted page", () => {
  const readingPage = {}
  it.each(["response-first", "rows-first"])("captures a first body reached after early prefetch (%s)", async order => {
    let messages = Array.from({ length: 50 }, (_, index) => message(index + 40))
    const before = {}, received = {}
    let complete!: (result: MessageRequestResult) => void
    const completed = new Promise<MessageRequestResult>(resolve => { complete = resolve })
    const older = vi.fn(() => ({ accepted: true as const, completed }))
    const view = (window = before, fetching = false) => React.createElement(MessageList, {
      channel: "general", messages, messageWindow: window, initialScrollReady: true,
      initialPositionMessageId: "m65", positionDataState: "ready", hasMore: true,
      hasMoreNewer: true, messageNeighborhood: { page: readingPage, older: messages.length === 50, newer: false }, isFetchingOlder: fetching, onLoadOlder: older, onOpenThread: vi.fn(),
    })
    const renderer = render(view())
    resize()
    const root = renderer.getByTestId(tid.messageScroller)
    expect(root.querySelector('[data-message-row-key="rail:leading"]')).toBeNull()
    fireEvent.wheel(root, { deltaY: -20 })
    act(() => root.scrollTo({ top: root.clientHeight }))
    resize(0)
    runFrames(1)
    expect(older).toHaveBeenCalledOnce()
    const trace: Array<Record<string, unknown>> = []
    const record = (phase: string) => trace.push({ phase, top: root.scrollTop, height: root.scrollHeight,
      body: messageOffset(root, "m40"), pending: anchorState.current!.paginationRequestPending })
    onTestFinished(() => {
      if (process.env.ALOOK_SCROLL_TRACE === "1") process.stdout.write(`MESSAGE_LATE_FIRST_BODY_TRACE ${JSON.stringify({ order, trace })}\n`)
    })
    renderer.rerender(view(before, true))
    const firstRow = root.querySelector<HTMLElement>('[data-msg-id="m40"]')!.closest<HTMLElement>("[data-index]")!
    const firstStart = root.scrollTop + firstRow.getBoundingClientRect().top - root.getBoundingClientRect().top
    fireEvent.wheel(root, { deltaY: -20 })
    act(() => root.scrollTo({ top: firstStart + 20 }))
    resize(0)
    runFrames(1)
    const bodyInset = () => {
      const body = root.querySelector<HTMLElement>('[data-msg-id="m40"]')!
      return body.getBoundingClientRect().top - body.closest("[data-index]")!.getBoundingClientRect().top
    }
    const top = messageOffset(root, "m40")!
    record("first-body-before-publication")
    const inset = bodyInset()
    expect(inset).toBeGreaterThan(0)
    const publish = () => { messages = [...Array.from({ length: 39 }, (_, index) => message(index + 1)), ...messages] }
    if (order === "rows-first") {
      publish()
      renderer.rerender(view(before, true))
      resize(0)
      expect.soft(messageOffset(root, "m40")).toBeCloseTo(top, 0)
      runFrames(1)
      record("rows-before-receipt")
      expect.soft(messageOffset(root, "m40")).toBeCloseTo(top, 0)
      expect(anchorState.current!.paginationRequestPending).toBe(true)
    }
    await act(async () => { complete({ status: "success", window: received }) })
    if (order === "response-first") publish()
    renderer.rerender(view(received))
    resize(0)
    record("response-measured")
    expect.soft(messageOffset(root, "m40")).toBeCloseTo(top, 0)
    runFrames()
    record("response-frames")
    expect(bodyInset()).toBe(inset / 2)
    expect(messageOffset(root, "m40")).toBeCloseTo(top, 0)
    expect(anchorState.current!.paginationRequestPending).toBe(false)
    expect(older).toHaveBeenCalledOnce()
  })

  it.each([
    ["older", "response-first", "edge"], ["older", "rows-first", "edge"],
    ["newer", "response-first", "edge"], ["newer", "rows-first", "edge"],
    ["older", "response-first", "away"], ["older", "rows-first", "away"],
    ["newer", "response-first", "away"], ["newer", "rows-first", "away"],
  ] as const)("keeps the current reading point for %s %s while scrolling at %s", async (direction, order, position) => {
    let messages = Array.from({ length: 50 }, (_, index) => message(index + 40))
    const before = {}, received = {}
    let complete!: (result: MessageRequestResult) => void
    const completed = new Promise<MessageRequestResult>(resolve => { complete = resolve })
    const request = { accepted: true as const, completed }
    const older = vi.fn(() => direction === "older" ? request : { accepted: false as const })
    const newer = vi.fn(() => direction === "newer" ? request : { accepted: false as const })
    const view = (window = before, fetching = false) => React.createElement(MessageList, {
      channel: "general", messages, messageWindow: window, initialScrollReady: true,
      initialPositionMessageId: "m65", positionDataState: "ready", hasMore: true, hasMoreNewer: true,
      messageNeighborhood: { page: readingPage, older: direction === "older" && messages.length === 50, newer: direction === "newer" && messages.length === 50 },
      isFetchingOlder: fetching && direction === "older", isFetchingNewer: fetching && direction === "newer",
      onLoadOlder: older, onLoadNewer: newer, onOpenThread: vi.fn(),
    })
    const renderer = render(view())
    resize()
    const root = renderer.getByTestId(tid.messageScroller)
    const trace: Array<Record<string, unknown>> = []
    let writeCount = 0
    const record = (phase: string, input: Record<string, unknown> = {}) => {
      const viewport = root.getBoundingClientRect()
      trace.push({ phase, time: performance.now(), timerTime: Date.now(), itemCount: messages.length, scrollTop: root.scrollTop, scrollHeight: root.scrollHeight,
        paginationPending: anchorState.current!.paginationRequestPending,
        visible: Array.from(root.querySelectorAll<HTMLElement>("[data-msg-id]")).flatMap(body => {
          const rect = body.getBoundingClientRect()
          return rect.bottom > viewport.top + 1 && rect.top < viewport.bottom - 1
            ? [{ id: body.dataset.msgId, offset: rect.top - viewport.top }] : []
        }), writes: scrollFixture.scrollCalls.slice(writeCount), ...input })
      writeCount = scrollFixture.scrollCalls.length
    }
    onTestFinished(() => {
      if (process.env.ALOOK_SCROLL_TRACE === "1") process.stdout.write(`MESSAGE_PAGE_INPUT_TRACE ${JSON.stringify({ direction, order, position, trace })}\n`)
    })
    record("initial-ready")
    expect(root.querySelector('[data-read-position-ready="true"]')).not.toBeNull()
    expect(older).toHaveBeenCalledTimes(direction === "older" ? 1 : 0)
    expect(newer).toHaveBeenCalledTimes(direction === "newer" ? 1 : 0)
    const edge = direction === "older" ? 0 : root.scrollHeight - root.clientHeight
    fireEvent.wheel(root, { deltaY: edge - root.scrollTop })
    act(() => root.scrollTo({ top: edge }))
    resize(0)
    runFrames(1)
    const load = direction === "older" ? older : newer
    expect(load).toHaveBeenCalledOnce()
    record("accepted-page")
    renderer.rerender(view(before, true))
    if (position === "edge") {
      const measuredEdge = direction === "older" ? 0 : root.scrollHeight - root.clientHeight
      fireEvent.wheel(root, { deltaY: measuredEdge - root.scrollTop })
      act(() => root.scrollTo({ top: measuredEdge }))
      resize(0)
      runFrames(1)
      record("measured-edge-precondition")
      expect(direction === "older" ? root.scrollTop : root.scrollHeight - root.clientHeight - root.scrollTop).toBeLessThanOrEqual(1)
    }
    for (let step = 1; step <= 3; step++) {
      const delta = (direction === "older" ? -1 : 1) * (position === "edge" ? 30 : -120)
      const previous = root.scrollTop
      const max = Math.max(0, root.scrollHeight - root.clientHeight)
      const offset = Math.max(0, Math.min(previous + delta, max))
      fireEvent.wheel(root, { deltaY: delta })
      act(() => root.scrollTo({ top: offset }))
      expect((root.scrollTop - previous) * delta).toBeGreaterThanOrEqual(0)
      expect(root.scrollTop).toBeCloseTo(offset, 0)
      runFrames(1)
      record(`pending-input-${step}`, { wheelDelta: delta, requestedTop: offset })
      if (position === "edge") expect(direction === "older" ? root.scrollTop : root.scrollHeight - root.clientHeight - root.scrollTop).toBeLessThanOrEqual(1)
    }
    const body = visibleMessage(root)
    expect(body).toBeDefined()
    const readingId = body!.dataset.msgId!
    const currentOffset = messageOffset(root, readingId)!
    record("before-response", { readingId, readingOffset: currentOffset })
    const publishRows = () => {
      messages = direction === "older"
        ? [...Array.from({ length: 39 }, (_, index) => message(index + 1)), ...messages]
        : [...messages, ...Array.from({ length: 39 }, (_, index) => message(index + 90))]
    }
    if (order === "rows-first") {
      publishRows()
      renderer.rerender(view(before, true))
      resize(0)
      runFrames(1)
      record("rows-before-receipt")
      expect(messageOffset(root, readingId), `${direction}/${position}: rows commit before receipt preserves the reading body`).toBeCloseTo(currentOffset, 0)
    }
    await act(async () => { complete({ status: "success", window: received }) })
    record("receipt-completed")
    if (order === "response-first") publishRows()
    renderer.rerender(view(received))
    resize(0)
    runFrames(1)
    record("response-and-first-measurement")
    const afterResponse = messageOffset(root, readingId)
    expect(afterResponse, `${direction}/${order}/${position}: current reading row ${readingId} remains mounted`).not.toBeNull()
    expect(Math.abs(afterResponse! - currentOffset), `${direction}/${order}/${position}: response preserves current visible message`).toBeLessThanOrEqual(1)
    let expectedOffset = currentOffset
    for (let step = 1; step <= 3; step++) {
      const delta = direction === "older" ? -20 : 20
      const previous = root.scrollTop
      const inputDelta = Math.max(0, Math.min(previous + delta, root.scrollHeight - root.clientHeight)) - previous
      expectedOffset -= inputDelta
      fireEvent.wheel(root, { deltaY: delta })
      act(() => root.scrollTo({ top: previous + delta }))
      runFrames(1)
      record(`post-response-input-${step}`, { wheelDelta: delta, requestedTop: previous + delta })
      resize(0)
      runFrames(1)
      record(`post-input-measurement-${step}`)
      const afterInput = messageOffset(root, readingId)
      expect(afterInput).not.toBeNull()
      expect(Math.abs(afterInput! - expectedOffset)).toBeLessThanOrEqual(1)
    }
    const settled = root.scrollTop
    runFrames(12)
    resize(0)
    record("final-quiet-control")
    expect(root.scrollTop).toBeCloseTo(settled, 0)
    expect(load).toHaveBeenCalledOnce()
  })
  it("completes real manual reading after takeover of a settling older body anchor", async () => {
    let messages = Array.from({ length: 50 }, (_, index) => message(index + 40))
    const before = {}, received = {}, reading = vi.fn()
    let complete!: (result: MessageRequestResult) => void
    const completed = new Promise<MessageRequestResult>(resolve => { complete = resolve })
    const older = vi.fn(() => ({ accepted: true as const, completed }))
    const view = (window = before, fetching = false) => React.createElement(MessageList, {
      channel: "general", messages, messageWindow: window, initialScrollReady: true,
      initialPositionMessageId: "m65", positionDataState: "ready", hasMore: true,
      hasMoreNewer: true, messageNeighborhood: { page: readingPage, older: messages.length === 50, newer: false },
      isFetchingOlder: fetching, onLoadOlder: older, onReadingMessage: reading, onOpenThread: vi.fn(),
    })
    const renderer = render(view())
    resize()
    expect(older).toHaveBeenCalledOnce()
    renderer.rerender(view(before, true))
    const root = renderer.getByTestId(tid.messageScroller)
    fireEvent.wheel(root, { deltaY: -800 })
    act(() => root.scrollTo({ top: 0 }))
    resize()
    const point = messageOffset(root, "m40")!
    expect(point).not.toBeNull()
    await act(async () => { complete({ status: "success", window: received }) })
    messages = [...Array.from({ length: 39 }, (_, index) => message(index + 1)), ...messages]
    renderer.rerender(view(received))
    resize(0)
    runFrames(1)
    expect(Math.abs(messageOffset(root, "m40")! - point)).toBeLessThanOrEqual(1)
    reading.mockClear()
    fireEvent.wheel(root, { deltaY: -800 })
    act(() => root.scrollTo({ top: 0 }))
    runFrames(1)
    fireEvent.wheel(root, { deltaY: -800 })
    resize(50)
    expect(reading).toHaveBeenCalledWith("m1")
    expect(anchorState.current!.paginationRequestPending).toBe(false)
    expect(root.scrollTop).toBe(0)
    expect(older).toHaveBeenCalledOnce()
  })

  it.each(["response-first", "rows-first"] as const)("retains a stopped body when the initial newer neighbor reaches latest (%s)", async order => {
    let messages = Array.from({ length: 50 }, (_, index) => message(index + 40))
    const before = {}, received = {}
    let complete!: (result: MessageRequestResult) => void
    const completed = new Promise<MessageRequestResult>(resolve => { complete = resolve })
    const newer = vi.fn(() => ({ accepted: true as const, completed }))
    const view = (window = before, fetching = false) => React.createElement(MessageList, {
      channel: "general", messages, messageWindow: window, initialScrollReady: true,
      initialPositionMessageId: "m65", positionDataState: "ready", hasMore: true,
      hasMoreNewer: messages.length === 50, messageNeighborhood: { page: readingPage, older: false, newer: messages.length === 50 },
      isFetchingNewer: fetching, onLoadNewer: newer, onOpenThread: vi.fn(),
    })
    const renderer = render(view())
    resize()
    expect(newer).toHaveBeenCalledOnce()
    renderer.rerender(view(before, true))
    const root = renderer.getByTestId(tid.messageScroller)
    act(() => root.scrollTo({ top: root.scrollHeight }))
    resize()
    const body = visibleMessage(root)!
    expect(body).toBeDefined()
    const id = body.dataset.msgId!, point = messageOffset(root, id)!
    expect(point).not.toBeNull()
    expect(anchorState.current!.followingTail).toBe(false)
    const publish = () => { messages = [...messages, ...Array.from({ length: 39 }, (_, index) => message(index + 90))] }
    if (order === "rows-first") {
      publish()
      renderer.rerender(view(before, true))
      resize()
      expect(messageOffset(root, id)).not.toBeNull()
      expect(Math.abs(messageOffset(root, id)! - point)).toBeLessThanOrEqual(1)
    }
    await act(async () => { complete({ status: "success", window: received }) })
    if (order === "response-first") publish()
    renderer.rerender(view(received))
    resize(50)
    expect(messageOffset(root, id)).not.toBeNull()
    expect(Math.abs(messageOffset(root, id)! - point)).toBeLessThanOrEqual(1)
    expect(root.scrollHeight - root.clientHeight - root.scrollTop).toBeGreaterThan(40)
    expect(newer).toHaveBeenCalledOnce()
    expect(anchorState.current!.paginationRequestPending).toBe(false)
    expect(root.querySelector("[data-read-position-ready]")).toHaveAttribute("data-read-position-ready", "true")
  })

  it("never flashes scroll-to-present in ComposerAccessoryRail during async smooth scroll after local submit", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const originalScrollTo = HTMLElement.prototype.scrollTo
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") return
      return Reflect.apply(originalScrollTo, this, [options])
    })

    const baseMessages = Array.from({ length: 30 }, (_, index) => message(index + 1))
    const FooterSlotProvider = ConversationFooterSlotProvider as React.ComponentType<{
      reserveAccessorySlot?: boolean
      children?: React.ReactNode
    }>
    const view = (messages = baseMessages, localSubmitVersion = 0) => React.createElement(
      FooterSlotProvider,
      { reserveAccessorySlot: true },
      React.createElement(
        React.Fragment,
        null,
        React.createElement(MessageList, {
          channel: "general",
          messages,
          initialScrollReady: true,
          positionDataState: "ready",
          hasMore: false,
          hasMoreNewer: false,
          localSubmitVersion,
          onOpenThread: vi.fn(),
        }),
        React.createElement(ConversationFooterShell, null, React.createElement("div")),
      ),
    )

    const renderer = render(view())
    resize()
    const root = renderer.getByTestId(tid.messageScroller)
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()

    const afterFirstSubmit = [...baseMessages, message(31)]
    renderer.rerender(view(afterFirstSubmit, 1))
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()

    const maxAfterFirst = root.scrollHeight - root.clientHeight
    act(() => {
      root.scrollTop = Math.max(0, maxAfterFirst - 40)
      root.dispatchEvent(new Event("scroll"))
    })
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()
    act(() => {
      root.scrollTop = maxAfterFirst
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()

    fireEvent.wheel(root, { deltaY: -400 })
    act(() => {
      root.scrollTop = 100
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(renderer.getByTestId(tid.scrollToPresent)).toBeVisible()

    const afterHistorySubmit = [...afterFirstSubmit, message(32)]
    renderer.rerender(view(afterHistorySubmit, 2))
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()

    const maxAfterSecond = root.scrollHeight - root.clientHeight
    act(() => {
      root.scrollTop = Math.round((100 + maxAfterSecond) / 2)
      root.dispatchEvent(new Event("scroll"))
    })
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()
    act(() => {
      root.scrollTop = maxAfterSecond
      root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()
    renderer.unmount()
  })
})
