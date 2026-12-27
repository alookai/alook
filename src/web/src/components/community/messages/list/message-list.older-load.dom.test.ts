import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { MessageList } from "./message-list"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "../composer/conversation-footer-shell"
import { installMessageScrollFixture, restoreMessageScrollFixture, resize, runFrames } from "@/test/message-scroll-fixture"
import type { MessageRequestResult } from "@/lib/community/messages/message-position"

const breakpoint = vi.hoisted(() => ({ value: "desktop" as "desktop" | "mobile" }))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => breakpoint.value }))
vi.mock("../message-row", () => ({ MessageRow: () => React.createElement("div") }))
vi.mock("@/components/ui/number-ticker", () => ({ NumberTicker: ({ value }: { value: number }) => React.createElement("span", null, value) }))

describe("MessageList native range pagination", () => {
  const readingPage = {}
  it.each(["response-first", "rows-first"] as const)("serializes accepted older requests through body settlement (%s)", async order => {
    const message = (i: number) => ({ id: `m${i}`, type: "chat" as const, authorId: "alice", authorName: "Alice", content: "hi", createdAt: new Date(i * 1000).toISOString() })
    let messages = Array.from({ length: 50 }, (_, i) => message(i + 40))
    const before = {}, received = {}
    let complete!: (result: MessageRequestResult) => void
    const completed = new Promise<MessageRequestResult>(resolve => { complete = resolve })
    const onLoadOlder = vi.fn(() => ({ accepted: true as const, completed }))
    const view = (messageWindow = before, isFetchingOlder = false, positionDataState: "ready" | "pending" = "ready") => React.createElement(MessageList, {
      channel: "general", messages, messageWindow, initialScrollReady: true, positionDataState,
      hasMore: true, messageNeighborhood: { page: readingPage, older: messages.length === 50, newer: false }, onLoadOlder, isFetchingOlder, onOpenThread: vi.fn(),
    })
    const renderer = render(view())
    resize()
    const root = renderer.getByTestId(tid.messageScroller)
    fireEvent.wheel(root, { deltaY: -30000 })
    act(() => root.scrollTo({ top: 0 }))
    resize()
    expect(onLoadOlder).toHaveBeenCalledOnce()
    const top = renderer.getByTestId(tid.message("m40")).getBoundingClientRect().top
    renderer.rerender(view(before, true))
    if (order === "rows-first") {
      messages = [...Array.from({ length: 39 }, (_, i) => message(i + 1)), ...messages]
      renderer.rerender(view(before, true))
      resize()
    }
    await act(async () => { complete({ status: "success", window: received }) })
    renderer.rerender(view(received, false, "pending"))
    resize()
    expect(onLoadOlder).toHaveBeenCalledOnce()
    if (order === "response-first") messages = [...Array.from({ length: 39 }, (_, i) => message(i + 1)), ...messages]
    renderer.rerender(view(received))
    resize()
    expect(renderer.getByTestId(tid.message("m40")).getBoundingClientRect().top).toBeCloseTo(top, 0)
    expect(onLoadOlder).toHaveBeenCalledOnce()
  })
  it("loads and settles ordinary older pages after explicit positioning failure while read remains closed", () => {
    const messages = Array.from({ length: 50 }, (_, i) => ({
      id: `m${i}`,
      type: "chat" as const,
      authorId: "alice",
      authorName: "Alice",
      content: "hi",
      createdAt: new Date(0).toISOString(),
    }))
    const onLoadOlder = vi.fn()
    const view = (isFetchingOlder: boolean, positionDataState: "pending" | "ready" | "error" = "ready") => React.createElement(MessageList, { channel: "general", messages, initialScrollReady: true, positionDataState, scrollToMessageId: "not-loaded", hasMore: true, messageNeighborhood: { page: readingPage, older: true, newer: false }, onLoadOlder, isFetchingOlder, onOpenThread: vi.fn() })
    const renderer = render(view(false, "pending"))
    resize()
    const scroller = renderer.getByTestId(tid.messageScroller)
    act(() => { scroller.scrollTo({ top: 0 }) })
    runFrames()
    expect(onLoadOlder).not.toHaveBeenCalled()
    renderer.rerender(view(false, "error"))
    renderer.rerender(view(false))
    runFrames()
    act(() => { scroller.scrollTo({ top: 0 }) })
    resize()
    expect(renderer.container.querySelector("[data-read-position-ready]")).toHaveAttribute("data-read-position-ready", "false")
    expect(onLoadOlder).toHaveBeenCalledOnce()
    renderer.rerender(view(true))
    resize()
    renderer.rerender(view(false))
    resize()
    expect(onLoadOlder).toHaveBeenCalledTimes(2)
    expect(renderer.container.querySelector("[data-read-position-ready]")).toHaveAttribute("data-read-position-ready", "false")
  })

  it.each([
    ["header", "alice", false], ["first", "alice", false], ["inside", "alice", false],
    ["header", "bob", false], ["first", "bob", false], ["inside", "bob", false],
    ["first", "alice", true], ["inside", "alice", true], ["return", "bob", true],
  ] as const)("retains the first-window body at the %s fold with older author %s and pending move %s", (fold, olderAuthor, pendingMove) => {
    const message = (i: number) => ({ id: `m${i}`, type: "chat" as const, authorId: "alice", authorName: "Alice", content: "hi", createdAt: new Date(i * 1000).toISOString() })
    let messages = Array.from({ length: 50 }, (_, i) => message(i + 40))
    let missingOlder = false
    const onLoadOlder = vi.fn()
    const view = (isFetchingOlder: boolean, hasMore = true, positionDataState: "pending" | "ready" | "error" = "ready") => React.createElement(MessageList, { channel: "general", messages, initialScrollReady: true, positionDataState, scrollToMessageId: "not-loaded", hasMore, messageNeighborhood: { page: readingPage, older: missingOlder && hasMore, newer: false }, onLoadOlder, isFetchingOlder, onOpenThread: vi.fn() })
    const renderer = render(view(false, fold === "header" || pendingMove, "pending"))
    resize()
    renderer.rerender(view(false, fold === "header" || pendingMove, "error"))
    renderer.rerender(view(false, fold === "header" || pendingMove))
    runFrames()
    const root = renderer.getByTestId(tid.messageScroller)
    act(() => root.scrollTo({ top: 0 }))
    resize()
    const body = renderer.getByTestId(tid.message("m40"))
    const row = body.closest<HTMLElement>("[data-message-row-key]")!
    expect(row.style.paddingBlock).toBe("8px 4px")
    const moveToFold = () => {
      const start = root.scrollTop + row.getBoundingClientRect().top - root.getBoundingClientRect().top
      act(() => root.scrollTo({ top: start + (fold === "inside" ? 30 : 0) }))
      resize()
      if (fold === "return") {
        act(() => root.scrollTo({ top: 0 }))
        resize()
      }
    }
    if (!pendingMove && fold !== "header") {
      expect(onLoadOlder).not.toHaveBeenCalled()
      moveToFold()

    }
    missingOlder = true
    renderer.rerender(view(false))
    resize()
    expect(onLoadOlder).toHaveBeenCalledOnce()
    renderer.rerender(view(true))
    resize()
    if (pendingMove) moveToFold()
    const before = body.getBoundingClientRect().top - root.getBoundingClientRect().top
    messages = [...Array.from({ length: 39 }, (_, i) => ({ ...message(i + 1), authorId: olderAuthor })), ...messages]
    missingOlder = false
    renderer.rerender(view(false))
    resize()
    const after = renderer.getByTestId(tid.message("m40"))
    expect(after.closest<HTMLElement>("[data-message-row-key]")!.style.paddingBlock).toBe(olderAuthor === "alice" ? "4px 4px" : "8px 4px")
    const offset = after.getBoundingClientRect().top - root.getBoundingClientRect().top
    expect(Math.abs(offset - before)).toBeLessThanOrEqual(1)
    expect(renderer.container.querySelector("[data-read-position-ready]")).toHaveAttribute("data-read-position-ready", "false")
  })
  beforeEach(() => { breakpoint.value = "desktop"; installMessageScrollFixture() })
  afterEach(restoreMessageScrollFixture)
  it.each([["mobile", 40], ["desktop", 40]] as const)("keeps %s body-to-viewport clearance at %ipx with symmetric row padding", (stage, gap) => {
    breakpoint.value = stage
    const messages = Array.from({ length: 14 }, (_, i) => ({
      id: `m${i}`,
      type: "chat" as const,
      authorName: "Alice",
      content: "hi",
      createdAt: new Date(0).toISOString(),
    }))
    const renderer = render(React.createElement(ConversationFooterSlotProvider, null,
      React.createElement(MessageList, { channel: "general", messages, loading: false, hasMore: false, onOpenThread: vi.fn() }),
      React.createElement(ConversationFooterShell, null, React.createElement("textarea")),
    ))
    resize()
    runFrames()
    const scroller = renderer.getByTestId(tid.messageScroller)
    act(() => { scroller.scrollTo({ top: scroller.scrollHeight }) })
    resize()
    const tail = renderer.getByTestId(tid.message("m13"))
    const wrapper = tail.closest<HTMLElement>("[data-index]")!
    expect(tail.getBoundingClientRect().top - wrapper.getBoundingClientRect().top).toBe(8)
    expect(wrapper.getBoundingClientRect().bottom - tail.getBoundingClientRect().bottom).toBe(8)
    expect(scroller.getBoundingClientRect().bottom - tail.getBoundingClientRect().bottom).toBe(gap)
  })
  it("stops automatic pagination on the existing Query error surface", () => {
    const messages = Array.from({ length: 50 }, (_, i) => ({
      id: `m${i}`,
      type: "chat" as const,
      authorName: "Alice",
      content: "hi",
      createdAt: new Date(0).toISOString(),
    }))
    const onLoadOlder = vi.fn()
    const makeView = (error: Error | null) => React.createElement(MessageList, { channel: "general", messages, loading: false, hasMore: true, messageNeighborhood: { page: readingPage, older: true, newer: false }, onLoadOlder, initialLoadError: error, onOpenThread: vi.fn() })
    const renderer = render(makeView(new Error("page failed after retries")))
    resize()
    runFrames()
    const scroller = renderer.getByTestId(tid.messageScroller)
    fireEvent.wheel(scroller, { deltaY: -400 })
    act(() => { scroller.scrollTo({ top: 0 }) })
    runFrames()
    resize()
    expect(onLoadOlder).not.toHaveBeenCalled()
    renderer.rerender(makeView(null))
    runFrames()
    expect(onLoadOlder).toHaveBeenCalledOnce()
  })

  it("does not chain settled neighbors until the reading page changes", () => {
    const messages = Array.from({ length: 50 }, (_, i) => ({
      id: `m${i}`,
      type: "chat" as const,
      authorName: "Alice",
      content: "hi",
      createdAt: new Date(0).toISOString(),
    }))
    const onLoadOlder = vi.fn()
    let page = readingPage
    let missingOlder = true
    const view = (isFetchingOlder: boolean, hasMore = true) => React.createElement(MessageList, { channel: "general", messages, loading: false, hasMore, messageNeighborhood: { page, older: missingOlder && hasMore, newer: false }, onLoadOlder, isFetchingOlder, onOpenThread: vi.fn() })
    const renderer = render(view(false))
    resize()
    runFrames()
    const scroller = renderer.getByTestId(tid.messageScroller)
    expect(onLoadOlder).toHaveBeenCalledOnce()
    renderer.rerender(view(true))
    fireEvent.wheel(scroller, { deltaY: -400 })
    act(() => { scroller.scrollTo({ top: 0 }) })
    runFrames()
    expect(onLoadOlder).toHaveBeenCalledOnce()
    missingOlder = false
    renderer.rerender(view(false))
    runFrames()
    resize()
    expect(onLoadOlder).toHaveBeenCalledOnce()
    page = {}
    missingOlder = true
    renderer.rerender(view(false))
    runFrames()
    resize()
    expect(onLoadOlder).toHaveBeenCalledTimes(2)
    renderer.rerender(view(true))
    renderer.rerender(view(false, false))
    runFrames()
    resize()
    expect(onLoadOlder).toHaveBeenCalledTimes(2)
    renderer.unmount()
  })
})
