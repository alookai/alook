import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import React from "react"
import { MessageList } from "./message-list"
import { DesktopPaneContext, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import type { ImagePreview } from "@/lib/community/models/message"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "../composer/conversation-footer-shell"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { installMessageScrollFixture, restoreMessageScrollFixture, resize, runFrames, scrollFixture, bodyTop } from "@/test/message-scroll-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { captureChannelMetadataToken } from "@/lib/community/navigation/conversation-qualification"
import type { ConversationListScope } from "@/lib/community/navigation/conversation-qualification"
import { tid } from "@/lib/community/testids"
import { clearMessageListHeightCache, recordMeasuredItemSize, recordObservedScrollRect, resolveItemCacheKey } from "./message-list-height-cache"
import { flattenMessageItems } from "@/lib/community/messages/message-list-items"
import { hashKey } from "@tanstack/react-query"
import type { MessageRequestResult } from "@/lib/community/messages/message-position"

vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("../message-row", () => ({
  MessageRow: ({ m, onPreviewImage }: { m: { id: string }; onPreviewImage?: (image: ImagePreview) => void }) =>
    onPreviewImage ? React.createElement("button", {
      onClick: () => onPreviewImage({ key: m.id + ":0", originalUrl: "/" + m.id, name: "Photo" }),
    }, "Open " + m.id) : React.createElement("div"),
}))
vi.mock("@/components/ui/number-ticker", () => ({ NumberTicker: ({ value }: { value: number }) => React.createElement("span", null, value) }))

describe("MessageList loading-to-loaded mount identity", () => {
  beforeEach(installMessageScrollFixture)
  afterEach(restoreMessageScrollFixture)

  it("keeps image previews in the original lightbox with stable attachment ids even inside DesktopPaneContext", () => {
    const open = vi.fn<(item: DesktopPaneContent) => void>()
    const preview = vi.fn<(image: ImagePreview) => void>()
    const messages = ["first", "second"].map((id, index) => ({
      id, type: "chat" as const, authorId: "peer", createdAt: new Date(index * 1000).toISOString(),
      attachments: [{ kind: "image" as const, id: index ? "asset" : undefined, name: "Photo", url: "/" + id }],
    }))
    const scene = (wide: boolean) => React.createElement(DesktopPaneContext.Provider, { value: wide ? open : null },
      React.createElement(MessageList, { channel: "general", messages, onOpenThread: vi.fn(), onPreviewImage: preview }))
    const view = render(scene(true))
    resize()
    fireEvent.click(view.getByRole("button", { name: "Open second" }))
    expect(open).not.toHaveBeenCalled()
    expect(preview.mock.calls[0]![0]).toMatchObject({ attachmentId: "asset", originalUrl: "/second" })
    expect(preview.mock.calls[0]![0].images?.map(item => item.originalUrl)).toEqual(["/first", "/second"])
    fireEvent.click(view.getByRole("button", { name: "Open first" }))
    expect(preview.mock.calls[1]![0].images?.map(item => item.originalUrl)).toEqual(["/first", "/second"])
    view.rerender(scene(false))
    fireEvent.click(view.getByRole("button", { name: "Open second" }))
    expect(preview.mock.calls[2]![0]).toMatchObject({ attachmentId: "asset", originalUrl: "/second" })
    expect(open).not.toHaveBeenCalled()
  })

  it.each([false, true])("finishes a foreground tail beyond one-screen paging through the existing present request, already pending=%s", async pending => {
    const entry = {}, before = {}, received = {}
    const rows = Array.from({ length: 14 }, (_, index) => ({
      id: `m${index}`,
      type: "chat" as const,
      authorId: "peer",
      authorName: "Alice",
      content: "Message",
      createdAt: new Date(index * 1000).toISOString(),
    }))
    let finish!: (result: MessageRequestResult) => void
    const completed = new Promise<MessageRequestResult>(resolve => { finish = resolve })
    const request = { accepted: true as const, completed }
    let sourceCommitted = false
    const present = vi.fn(() => sourceCommitted ? request : { accepted: false as const })
    const page = vi.fn(() => ({ accepted: false as const }))
    function Source({ active, hasMoreNewer, messages, messageWindow, presentPending }: {
      active: boolean; hasMoreNewer: boolean; messages: typeof rows; messageWindow: object; presentPending: boolean
    }) {
      React.useLayoutEffect(() => {
        sourceCommitted = active
        return () => { sourceCommitted = false }
      }, [active])
      return React.createElement(MessageList, {
        channel: "general", messages, onOpenThread: vi.fn(), positionEntry: entry, messageWindow, active,
        messageNeighborhood: { page: entry, older: false, newer: hasMoreNewer },
        hasMore: false, hasMoreNewer, onLoadNewer: page, onJumpToPresent: present, positionDataState: "ready",
        presentPending, presentRequest: presentPending ? request : null, isFetchingNewer: presentPending,
      })
    }
    const scene = (active: boolean, hasMoreNewer: boolean, messages = rows, messageWindow = before, presentPending = false) =>
      React.createElement(Source, { active, hasMoreNewer, messages, messageWindow, presentPending })
    const view = render(scene(true, false))
    resize()
    const root = view.getByTestId(tid.messageScroller)
    expect(root).not.toHaveClass("scroll-fade-b", "supports-[animation-timeline:scroll()]:scroll-fade-b")
    expect(root.parentElement).toHaveAttribute("data-slot", "message-list-fade-layer")
    expect(root.parentElement?.parentElement).toHaveAttribute("data-slot", "scroll-area")
    view.rerender(scene(false, false))
    resize()
    const partial = [...rows, ...Array.from({ length: 60 }, (_, index) => ({ ...rows[0], id: `partial${index}` }))]
    view.rerender(scene(false, true, partial, before, pending))
    resize()
    expect(root.scrollHeight - root.clientHeight - root.scrollTop).toBeGreaterThan(root.clientHeight)
    view.rerender(scene(true, true, partial, before, pending))
    resize()
    expect(present).toHaveBeenCalledTimes(pending ? 0 : 1)
    expect(page).not.toHaveBeenCalled()
    expect(root.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "false")
    await act(async () => { finish({ status: "success", window: received }); await completed })
    expect(root.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "false")
    const tail = [{ ...rows[0], id: "qualified-present-tail" }]
    view.rerender(scene(true, false, tail, received))
    resize()
    expect(view.getByTestId(tid.messageScroller)).toBe(root)
    expect(present).toHaveBeenCalledTimes(pending ? 0 : 1)
    expect(page).not.toHaveBeenCalled()
    expect(root.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "true")
    expect(Math.abs(root.scrollHeight - root.clientHeight - root.scrollTop)).toBeLessThanOrEqual(1)
  })

  it("keeps the existing newer paginator live while a pinned foreground resume waits for its tail", async () => {
    const entry = {}, before = {}, received = {}
    const rows = Array.from({ length: 14 }, (_, index) => ({
      id: `m${index}`,
      type: "chat" as const,
      authorId: "peer",
      authorName: "Alice",
      content: "Message",
      createdAt: new Date(index * 1000).toISOString(),
    }))
    let finish!: (result: MessageRequestResult) => void
    const completed = new Promise<MessageRequestResult>(resolve => { finish = resolve })
    const load = vi.fn(() => ({ accepted: true as const, completed }))
    const scene = (active: boolean, hasMoreNewer: boolean, messages = rows, messageWindow = before) => React.createElement(MessageList, {
      channel: "general", messages, onOpenThread: vi.fn(), positionEntry: entry, messageWindow,
      messageNeighborhood: { page: entry, older: false, newer: hasMoreNewer }, active, hasMore: false, hasMoreNewer, onLoadNewer: load, positionDataState: "ready",
    })
    const view = render(scene(true, false))
    resize()
    const root = view.getByTestId(tid.messageScroller)
    expect(root).not.toHaveClass("scroll-fade-b", "supports-[animation-timeline:scroll()]:scroll-fade-b")
    expect(root.parentElement).toHaveAttribute("data-slot", "message-list-fade-layer")
    expect(root.parentElement?.parentElement).toHaveAttribute("data-slot", "scroll-area")
    expect(root.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "true")
    view.rerender(scene(false, false))
    resize()
    const appended = [...rows, { ...rows[0], id: "hidden-append" }]
    view.rerender(scene(false, true, appended))
    resize()
    expect(load).not.toHaveBeenCalled()
    view.rerender(scene(true, true, appended))
    resize()
    expect(load).toHaveBeenCalledOnce()
    expect(root.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "false")
    await act(async () => { finish({ status: "success", window: received }) })
    const current = [...appended, { ...rows[0], id: "newer-page-tail" }]
    view.rerender(scene(true, false, current, received))
    resize()
    expect(view.getByTestId(tid.messageScroller)).toBe(root)
    expect(load).toHaveBeenCalledOnce()
    expect(root.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "true")
    expect(Math.abs(root.scrollHeight - root.clientHeight - root.scrollTop)).toBeLessThanOrEqual(1)
  })

  it("keeps the scroller and settles the first real row once across the prop transition", () => {
    const messages = [{
      id: "m1",
      type: "chat" as const,
      authorName: "Alice",
      content: "hi",
      createdAt: new Date(0).toISOString(),
    }]
    const view = (loading: boolean) => React.createElement(MessageList, { channel: "general", messages: loading ? [] : messages, loading, newDividerBefore: "m1", onOpenThread: vi.fn() })
    const renderer = render(view(true))
    resize()
    const root = renderer.getByTestId(tid.messageScroller)
    renderer.rerender(view(false))
    resize()
    expect(renderer.getByTestId(tid.messageScroller)).toBe(root)
    expect(renderer.container.querySelector('[data-msg-id="m1"]')).toBeInTheDocument()
    expect(renderer.container.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "true")
    expect(renderer.container.querySelector('[data-message-list-content]')).toHaveAttribute("aria-hidden", "false")
    const calls = scrollFixture.scrollCalls.length
    renderer.rerender(view(false))
    resize()
    expect(renderer.getByTestId(tid.messageScroller)).toBe(root)
    expect(scrollFixture.scrollCalls).toHaveLength(calls)
  })
  it("keeps true-empty typing clearance and removes that spacer when the first native row arrives", () => {
    const messages = [{
      id: "m1",
      type: "chat" as const,
      authorName: "Alice",
      content: "hi",
      createdAt: new Date(0).toISOString(),
    }]
    const view = (empty: boolean) => React.createElement(ConversationFooterSlotProvider, null,
      React.createElement(MessageList, { channel: "general", messages: empty ? [] : messages, loading: false, typingUsers: ["Alice"], onOpenThread: vi.fn() }),
      React.createElement(ConversationFooterShell, null, React.createElement("div", { "data-testid": "composer" })),
    )
    const renderer = render(view(true))
    resize()
    expect(renderer.container.querySelector('[data-msg-id]')).toBeNull()
    expect(renderer.container.querySelector('[data-message-empty-tail]')).toHaveStyle({ height: "40px" })
    expect(renderer.getByTestId(tid.composerAccessoryRail)).toBeInTheDocument()
    expect(renderer.getByTestId(tid.typingIndicator)).toHaveTextContent("Alice is typing")
    const root = renderer.getByTestId(tid.messageScroller)
    const typing = renderer.getByTestId(tid.typingIndicator)
    const footer = renderer.container.querySelector('[data-slot="community-conversation-footer"]')!
    expect(footer.contains(typing)).toBe(true)
    expect(root.contains(typing)).toBe(false)
    renderer.rerender(view(false))
    resize()
    expect(renderer.getByTestId(tid.messageScroller)).toBe(root)
    expect(footer.contains(renderer.getByTestId(tid.typingIndicator))).toBe(true)
    expect(renderer.container.querySelector('[data-message-empty-tail]')).toBeNull()
    expect(renderer.container.querySelectorAll('[data-index]')).toHaveLength(3)
    expect(renderer.container.querySelectorAll('[data-msg-id]')).toHaveLength(1)
    const rows = root.querySelector<HTMLElement>('[data-message-list-content] > div')!
    expect(rows.getBoundingClientRect().height).toBeLessThan(root.clientHeight)
    expect(rows.getBoundingClientRect().bottom).toBe(root.getBoundingClientRect().bottom)
    expect(root.querySelector<HTMLElement>('[data-msg-id="m1"]')!.getBoundingClientRect().bottom).toBe(root.clientHeight - 40)
    expect(root.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "true")
  })

  it("uses ordinary entry after loading and then retains the mounted list", async () => {
    const { client } = await createCommunityQueryOwner()
    const positionScope: ConversationListScope = { proof: captureChannelMetadataToken(client, "A"), tag: null }
    const messages = Array.from({ length: 40 }, (_, index) => ({ id: `m${index}`, type: "chat" as const,
      authorId: "peer", authorName: "Alice", content: "Message", createdAt: new Date(index * 1000).toISOString() }))
    const props = { channel: "A", onOpenThread: () => {}, positionScope }
    const first = render(React.createElement(MessageList, { ...props, messages }))
    resize()
    const root = first.getByTestId(tid.messageScroller)
    fireEvent.wheel(root, { deltaY: -30 })
    act(() => root.scrollTo({ top: 800 }))
    runFrames()
    resize()
    const before = root.scrollTop
    first.unmount()
    const second = render(React.createElement(MessageList, { ...props, messages: [], loading: true, initialScrollReady: false }))
    resize()
    second.rerender(React.createElement(MessageList, { ...props, messages, initialScrollReady: true, initialPositionMessageId: "m25" }))
    resize()
    const restored = second.getByTestId(tid.messageScroller)
    expect(restored.scrollTop).not.toBe(before)
    const entered = restored.scrollTop
    expect(restored.querySelector("[data-read-position-ready]")).toHaveAttribute("data-read-position-ready", "true")
    second.rerender(React.createElement(MessageList, { ...props, positionScope: { ...positionScope, proof: captureChannelMetadataToken(client, "A") }, messages, initialScrollReady: true, initialPositionMessageId: "m25", isFetching: true }))
    resize()
    expect(second.getByTestId(tid.messageScroller)).toBe(restored)
    expect(restored.scrollTop).toBeCloseTo(entered, 0)
  })

  it("preserves scroller and row DOM identity across undefined-to-qualified positionScope, accessEpoch, and channel generation bumps", async () => {
    const owner = await createCommunityQueryOwner()
    const messages = Array.from({ length: 12 }, (_, index) => ({
      id: `m${index}`,
      type: "chat" as const,
      authorId: "peer",
      authorName: "Alice",
      content: `Message ${index}`,
      createdAt: new Date(index * 1000).toISOString(),
    }))
    const baseProps = {
      channelId: "ch-stable",
      channel: "Stable",
      viewerUserId: "viewer",
      messages,
      onOpenThread: () => {},
    }
    const view = render(React.createElement(MessageList, { ...baseProps, positionScope: undefined }))
    resize()
    const scroller = view.getByTestId(tid.messageScroller)
    const row = scroller.querySelector('[data-msg-id="m11"]')
    expect(row).not.toBeNull()
    expect(view.container.querySelector("[data-message-positioning-skeleton]")).toBeNull()

    const firstScope: ConversationListScope = {
      proof: captureChannelMetadataToken(owner.client, "ch-stable"),
      tag: null,
    }
    view.rerender(React.createElement(MessageList, { ...baseProps, positionScope: firstScope }))
    resize()
    expect(view.getByTestId(tid.messageScroller)).toBe(scroller)
    expect(scroller.querySelector('[data-msg-id="m11"]')).toBe(row)

    act(() => {
      owner.runtime.ws.actions.revokeServerAccess("unrelated-server")
    })
    const bumpedScope: ConversationListScope = {
      proof: captureChannelMetadataToken(owner.client, "ch-stable"),
      tag: null,
    }
    expect(bumpedScope.proof.accessEpoch).not.toBe(firstScope.proof.accessEpoch)
    view.rerender(React.createElement(MessageList, { ...baseProps, positionScope: bumpedScope }))
    resize()
    expect(view.getByTestId(tid.messageScroller)).toBe(scroller)
    expect(scroller.querySelector('[data-msg-id="m11"]')).toBe(row)
    expect(view.container.querySelector("[data-message-positioning-skeleton]")).toBeNull()
    view.unmount()
    owner.client.clear()
  })
})


describe("peer arrival after upward takeover", () => {
  beforeEach(installMessageScrollFixture)
  afterEach(restoreMessageScrollFixture)
  it("retains the actual body through long idle and controller publication", async () => {
    scrollFixture.height = 1161
    scrollFixture.width = 883
    scrollFixture.bodyHeights.set("m165", 2872)
    const entry = {}, window = {}, page = {}
    const rows = Array.from({ length: 166 }, (_, index) => ({
      id: `m${index}`,
      seq: index + 1,
      type: "chat" as const,
      authorId: "peer",
      authorName: "Bob",
      content: "Message",
      createdAt: new Date(index * 1000).toISOString(),
    }))
    const reading = vi.fn()
    const newBoundary = { afterSeq: 166, target: null }
    function Scene({ messages, messageWindow }: { messages: typeof rows; messageWindow: object }) {
      const [, retain] = React.useState(false)
      const [read, setRead] = React.useState<string | null>(null)
      const onReading = React.useCallback((id: string) => { reading(id); setRead(id) }, [])
      return React.createElement(MessageList, { channel: "general", messages, positionEntry: entry, messageWindow,
        positionDataState: "ready", hasMore: false, hasMoreNewer: false,
        onOpenThread: () => {}, onUserTakeover: () => retain(true), onReadingMessage: onReading,
        messageNeighborhood: { page, older: false, newer: false },
        newBoundary,
        hero: React.createElement("span", null, read),
      })
    }
    const view = render(React.createElement(Scene, { messages: rows, messageWindow: window }))
    resize()
    const root = view.getByTestId(tid.messageScroller)
    fireEvent.wheel(root, { deltaY: -600 })
    act(() => root.scrollTo({ top: root.scrollHeight - root.clientHeight - 600 }))
    runFrames()
    const before = root.scrollTop, body = bodyTop(root, "m165")
    act(() => vi.advanceTimersByTime(155470))
    runFrames()
    expect(root.scrollTop).toBe(before)
    expect(bodyTop(root, "m165")).toBe(body)
    expect(root.scrollHeight - root.clientHeight - root.scrollTop).toBe(600)
    const messages = [...rows, { ...rows.at(-1)!, id: "peer167", seq: 167 }]
    await act(async () => { view.rerender(React.createElement(Scene, { messages, messageWindow: {} })) })
    resize()
    expect(view.getByTestId(tid.messageScroller)).toBe(root)
    expect(Math.abs(root.scrollTop - before)).toBeLessThanOrEqual(1)
    expect(Math.abs(bodyTop(root, "m165") - body)).toBeLessThanOrEqual(1)
    expect(root.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "true")
  })

  const makeSwitchMessages = (prefix: string, authorId: string, authorName: string, baseMs: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `${prefix}${i}`,
      seq: i + 1,
      type: "chat" as const,
      authorId,
      authorName,
      content: `Channel ${prefix.toUpperCase()} msg ${i}`,
      createdAt: new Date(baseMs + i * 1000).toISOString(),
    }))

  it("preserves the outer scroller DOM node across warm channel switches while showing the new channel messages", () => {
    const msgsA = makeSwitchMessages("a", "u1", "Alice", 1_700_000_000_000, 6)
    const msgsB = makeSwitchMessages("b", "u2", "Bob", 1_700_000_100_000, 6)
    const view = render(React.createElement(MessageList, {
      channelId: "ch-a",
      channel: "Alpha",
      viewerUserId: "viewer",
      messages: msgsA,
      positionEntry: {},
      positionDataState: "ready",
      onOpenThread: () => {},
    }))
    resize()
    const scroller = view.getByTestId(tid.messageScroller)
    expect(scroller.querySelector('[data-msg-id="a5"]')).not.toBeNull()

    view.rerender(React.createElement(MessageList, {
      channelId: "ch-b",
      channel: "Beta",
      viewerUserId: "viewer",
      messages: msgsB,
      positionEntry: {},
      positionDataState: "ready",
      onOpenThread: () => {},
    }))
    resize()
    expect(view.getByTestId(tid.messageScroller)).toBe(scroller)
    expect(scroller.querySelector('[data-msg-id="b5"]')).not.toBeNull()
    expect(scroller.querySelector('[data-msg-id="a5"]')).toBeNull()
    view.unmount()
  })

  it("resets scroll geometry, detached scroll input, and pending jump timers on warm channel switch", () => {
    const msgsA = makeSwitchMessages("a", "u1", "Alice", 1_700_000_000_000, 40)
    const msgsB = makeSwitchMessages("b", "u2", "Bob", 1_700_000_100_000, 40)
    const view = render(React.createElement(MessageList, {
      channelId: "ch-a",
      channel: "Alpha",
      viewerUserId: "viewer",
      messages: msgsA,
      newDividerBefore: "a35",
      positionEntry: {},
      positionDataState: "ready",
      onOpenThread: () => {},
    }))
    resize()
    const scroller = view.getByTestId(tid.messageScroller)
    // Detach upward in channel A (sets lastGeometry, previewAnchor, lastScrollInput, dividerVisibility).
    fireEvent.wheel(scroller, { deltaY: -400 })
    act(() => scroller.scrollTo({ top: 120 }))
    runFrames()
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(200)

    // Warm switch to channel B must land cleanly at B's tail without leaking A's detached state.
    view.rerender(React.createElement(MessageList, {
      channelId: "ch-b",
      channel: "Beta",
      viewerUserId: "viewer",
      messages: msgsB,
      positionEntry: {},
      positionDataState: "ready",
      onOpenThread: () => {},
    }))
    resize()
    runFrames()
    expect(view.getByTestId(tid.messageScroller)).toBe(scroller)
    expect(scroller.querySelector('[data-msg-id="b39"]')).not.toBeNull()
    expect(Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)).toBeLessThanOrEqual(1)
    expect(scroller.querySelector('[data-message-list-content]')).toHaveAttribute("data-read-position-ready", "true")
    view.unmount()
  })

  it("mounts warm unread channel at tail and exposes data-following-tail even when newBoundary and newDividerBefore are present", () => {
    clearMessageListHeightCache()
    const msgs = makeSwitchMessages("u", "u1", "Alice", 1_700_000_000_000, 40)
    const scopeKey = hashKey(["viewer", "ch-unread", null])
    recordObservedScrollRect(scopeKey, 320, 500)
    const flatTail = flattenMessageItems(msgs, "u30", false, false, "hidden", "viewer").findLast((item) => item.kind === "message")!
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(flatTail)!, 100, 320)

    const view = render(React.createElement(MessageList, {
      channelId: "ch-unread",
      channel: "Unread",
      viewerUserId: "viewer",
      messages: msgs,
      newDividerBefore: "u30",
      newBoundary: { afterSeq: 29, target: { id: "u30", channelId: "ch-unread", seq: 30, authorId: "u1" } },
      positionEntry: {},
      positionDataState: "ready",
      onOpenThread: () => {},
    }))
    const scroller = view.getByTestId(tid.messageScroller)
    // Even on frame 0 before resize/rAF, mountAtTail must render the tail message instead of starting at scrollTop=0 row 0.
    expect(scroller.querySelector('[data-msg-id="u39"]')).not.toBeNull()
    expect(scroller.querySelector('[data-msg-id="u0"]')).toBeNull()

    resize()
    runFrames()
    const content = scroller.querySelector("[data-message-list-content]")
    expect(content).toHaveAttribute("data-read-position-ready", "true")
    expect(content).toHaveAttribute("data-following-tail", "true")
    expect(Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)).toBeLessThanOrEqual(1)
    view.unmount()
  })
})
