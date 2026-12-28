import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import type { ForumThread } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"

const scrollToIndex = vi.fn()
let requestOlder: (() => void) | undefined
let sentinelEdge: string | undefined
let lastVirtualizerOptions: { overscan?: number; observeElementRect?: unknown } | undefined
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (opts: {
    count: number
    getItemKey: (index: number) => string | number
    overscan?: number
    observeElementRect?: unknown
  }) => {
    lastVirtualizerOptions = opts
    const { count, getItemKey } = opts
    return {
      options: { scrollMargin: 0, count, getItemKey },
      scrollToIndex,
      containerRef: vi.fn(),
      getTotalSize: () => count * 160,
      getVirtualItems: () => Array.from({ length: count }, (_, index) => ({
        key: getItemKey(index),
        index,
        start: index * 160,
      })),
      measureElement: () => {},
    }
  },
}))
vi.mock("@/hooks/community/use-virtual-cursor-pagination", () => ({
  useVirtualCursorPagination: ({ onLoad, edge }: { onLoad?: () => void; edge: string }) => {
    requestOlder = onLoad
    sentinelEdge = edge
  },
}))

const post = (id: string): ForumThread => ({
  id,
  name: id,
  messageCount: 1,
  lastMessageAt: "2026-08-07T00:00:00.000Z",
  parent: { authorName: "Alice", text: "root" },
  authorId: "alice",
  authorAvatar: "A",
  authorAvatarVersion: 0,
  openerMessageId: `m_${id}`,
  tags: [],
  preview: "preview",
  participants: [],
  participantCount: 1,
})

describe("ForumView scroll anchoring", () => {
  let ForumView: typeof import("./forum-view").ForumView
  const root = { scrollHeight: 300, scrollTop: 20, clientHeight: 200 }
  let scrollTopDescriptor: PropertyDescriptor | undefined
  let scrollHeightDescriptor: PropertyDescriptor | undefined
  let clientHeightDescriptor: PropertyDescriptor | undefined
  const props = (posts: ForumThread[], tag = "All", loadingMore = false) => ({
    forumChannelId: "forum_1",
    members: [],
    posts,
    tag,
    loadingMore,
    onTagChange: () => {},
    onOpenPost: () => {},
    onLoadMore: vi.fn(),
  })

  beforeEach(async () => {
    vi.resetModules()
    scrollToIndex.mockReset()
    requestOlder = undefined
    sentinelEdge = undefined
    root.scrollHeight = 300
    root.scrollTop = 20
    scrollTopDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop")
    scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight")
    clientHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")
    Object.defineProperties(HTMLElement.prototype, {
      scrollTop: {
        configurable: true,
        get: () => root.scrollTop,
        set: (value: number) => { root.scrollTop = value },
      },
      scrollHeight: { configurable: true, get: () => root.scrollHeight },
      clientHeight: { configurable: true, get: () => root.clientHeight },
    })
    ForumView = (await import("./forum-view")).ForumView
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    for (const [name, descriptor] of [
      ["scrollTop", scrollTopDescriptor],
      ["scrollHeight", scrollHeightDescriptor],
      ["clientHeight", clientHeightDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor)
      else delete HTMLElement.prototype[name]
    }
  })

  it("aligns the newest post to the top on first load and again after a tag switch", async () => {
    const view = render(createElement(ForumView, props([post("p1"), post("p2")])))
    expect(scrollToIndex).toHaveBeenLastCalledWith(0, { align: "start" })
    scrollToIndex.mockClear()
    view.rerender(createElement(ForumView, props([post("p3")], "bug")))
    expect(scrollToIndex).toHaveBeenCalledWith(0, { align: "start" })
  })

  it("loads older feed pages from the native bottom range without scroll-height compensation", async () => {
    const onLoadMore = vi.fn()
    const view = render(createElement(ForumView, { ...props([post("p3"), post("p2")]), onLoadMore }))
    act(() => requestOlder?.())
    expect(sentinelEdge).toBe("end")
    expect(onLoadMore).toHaveBeenCalledTimes(1)
    view.rerender(createElement(ForumView, { ...props([post("p3"), post("p2")], "All", true), onLoadMore }))
    root.scrollHeight = 500
    view.rerender(createElement(ForumView, { ...props([post("p3"), post("p2"), post("p1")]), onLoadMore }))
    expect(root.scrollTop).toBe(20)
  })

  it("retains measured titles across unrelated list renders and remeasures changed content and viewport", async () => {
    const clone = vi.spyOn(HTMLElement.prototype, "cloneNode")
    const first = { ...post("p1"), name: "Long wrapping forum title ".repeat(8), parentSeq: 205 }
    const second = { ...post("p2"), name: "Second title", parentSeq: 204 }
    const view = render(createElement(ForumView, props([first, second])))
    await act(async () => { await Promise.resolve() })
    expect(clone).not.toHaveBeenCalled()
    expect(view.getByTestId(tid.forumThreadTitleText("p1"))).toHaveClass("min-w-0", "truncate")
    expect(view.getByTestId(tid.forumThreadSeq("p1"))).toHaveClass("shrink-0", "whitespace-nowrap")
    for (let index = 0; index < 5; index++) {
      view.rerender(createElement(ForumView, props([{ ...first }, { ...second }], "All", index % 2 === 0)))
    }
    view.rerender(createElement(ForumView, props([first, second, { ...post("p3"), parentSeq: 203 }])))
    const changed = { ...first, name: "Changed wrapping title ".repeat(8), parentSeq: 999 }
    view.rerender(createElement(ForumView, props([changed, second])))
    expect(clone).not.toHaveBeenCalled()
    expect(view.getByTestId(tid.forumThreadTitle("p1"))).toHaveAttribute("aria-label", `${changed.name} #999`)
    expect(view.getByTestId(tid.forumThreadTitleText("p1")).textContent).toBe(changed.name)
    expect(view.getByTestId(tid.forumThreadSeq("p1"))).toHaveTextContent("#999")
  })

  it("updates the full title and sequence without a measured duplicate and keeps row activation", () => {
    const onOpenPost = vi.fn()
    const initial: ForumThread = { ...post("p1"), name: "Short title", parentSeq: 205 }
    const view = render(createElement(ForumView, { ...props([initial]), onOpenPost }))
    const heading = view.getByTestId(tid.forumThreadTitle("p1"))
    const title = view.getByTestId(tid.forumThreadTitleText("p1"))
    const sequence = view.getByTestId(tid.forumThreadSeq("p1"))
    expect(heading.textContent).toBe("Short title#205")
    expect(heading.getAttribute("aria-label")).toBe("Short title #205")
    expect(title.contains(sequence)).toBe(false)

    const name = "A long mobile forum title must truncate independently".repeat(8)
    view.rerender(createElement(ForumView, {
      ...props([{ ...initial, name, parentSeq: 987654321012345 }]), onOpenPost,
    }))
    expect(title.textContent).toBe(name)
    expect(sequence.textContent).toBe("#987654321012345")
    expect(heading.textContent).toBe(`${name}#987654321012345`)
    expect(heading.getAttribute("aria-label")).toBe(`${name} #987654321012345`)
    expect(heading.getAttribute("title")).toBe(name)
    fireEvent.click(title)
    fireEvent.keyDown(view.getByTestId(tid.forumThreadCard("p1")), { key: "Enter" })
    expect(onOpenPost.mock.calls).toEqual([["p1"], ["p1"]])

    view.rerender(createElement(ForumView, { ...props([{ ...initial, name, parentSeq: undefined }]), onOpenPost }))
    expect(view.queryByTestId(tid.forumThreadSeq("p1"))).toBeNull()
    expect(heading.textContent).toBe(name)
    expect(heading.getAttribute("aria-label")).toBe(name)
  })

  it("stages overscan on mount, uses ResizeObserver rect observer, and skips scrollToIndex at offset 0", () => {
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    root.scrollTop = 0
    scrollToIndex.mockClear()
    const manyPosts = Array.from({ length: 20 }, (_, i) => post(`p${i + 1}`))
    try {
      const view = render(createElement(ForumView, props(manyPosts)))
      expect((lastVirtualizerOptions?.observeElementRect as { name?: string })?.name).toBe(
        "observeCommunityVirtualizerRectFromResizeObserver",
      )
      expect(lastVirtualizerOptions?.overscan).toBe(2)
      expect(scrollToIndex).not.toHaveBeenCalled()

      act(() => {
        for (const cb of rafQueue.splice(0)) cb(16)
      })
      expect(lastVirtualizerOptions?.overscan).toBe(8)
      view.unmount()
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })
})
