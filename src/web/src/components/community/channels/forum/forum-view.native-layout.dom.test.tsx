import { createElement } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { act, fireEvent, mockElementGeometry, render } from "@/test/react-dom-harness"
import type { ForumThread } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { ForumView } from "./forum-view"

const posts: ForumThread[] = Array.from({ length: 100 }, (_, index) => ({
  id: `post-${index}`,
  name: `Long forum title ${index} `.repeat(6),
  parentSeq: 100 - index,
  messageCount: 1,
  lastMessageAt: "2026-10-21T00:00:00.000Z",
  parent: { authorName: "Alice", text: "root" },
  authorId: "alice",
  authorAvatar: "A",
  authorAvatarVersion: 0,
  openerMessageId: `opener-${index}`,
  tags: [],
  preview: "Preview text",
  participants: [],
  participantCount: 1,
}))
const observers = new Map<ResizeObserverCallback, Set<Element>>()
let rowHeight = (index: number) => 128 + index % 3 * 8

beforeEach(() => {
  observers.clear()
  rowHeight = (index: number) => 128 + index % 3 * 8
  vi.stubGlobal("ResizeObserver", class {
    private nodes = new Set<Element>()
    constructor(callback: ResizeObserverCallback) { observers.set(callback, this.nodes) }
    observe(node: Element) { this.nodes.add(node) }
    unobserve(node: Element) { this.nodes.delete(node) }
    disconnect() { this.nodes.clear() }
  })
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-index") ? rowHeight(Number(this.dataset.index)) : 0
  })
})

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it.each([{ kind: "short", name: "Short title" }, { kind: "long", name: "Long title ".repeat(40).trim() }])("preserves $kind title and action ownership while capabilities change", ({ name }) => {
  const open = vi.fn()
  const edit = vi.fn()
  const remove = vi.fn()
  const post = { ...posts[0], name, parentSeq: 42 }
  const props = {
    forumChannelId: "forum-actions", members: [], posts: [post], tag: "All",
    onTagChange: () => {}, onOpenPost: open, onEditPostTags: edit, onDeletePost: remove,
    onScrollRoot: (node: HTMLDivElement | null) => {
      if (node) mockElementGeometry(node, { clientHeight: 751, clientWidth: 390 })
    },
  }
  const view = render(createElement(ForumView, { ...props, canEditPostTags: () => false, canDeletePost: () => false }))
  const card = view.getByTestId(tid.forumThreadCard(post.id))
  const title = view.getByTestId(tid.forumThreadTitle(post.id))
  const text = view.getByTestId(tid.forumThreadTitleText(post.id))
  for (const actions of [1, 2, 3, 0]) {
    view.rerender(createElement(ForumView, {
      ...props, canEditPostTags: () => actions >= 2, canDeletePost: () => actions === 1 || actions === 3,
    }))
    expect(view.getByTestId(tid.forumThreadCard(post.id))).toBe(card)
    expect(view.getByTestId(tid.forumThreadTitle(post.id))).toBe(title)
    expect(view.getByTestId(tid.forumThreadTitleText(post.id))).toBe(text)
    expect(title).toHaveAccessibleName(`${name} #42`)
    expect(card.querySelectorAll("button")).toHaveLength(actions)
    if (actions >= 2) {
      fireEvent.click(view.getByTestId(tid.forumThreadArchiveBtn(post.id)))
      expect(edit).toHaveBeenLastCalledWith(post.id, ["archived"])
      expect(open).not.toHaveBeenCalled()
    }
  }
  fireEvent.click(text)
  fireEvent.keyDown(card, { key: "Enter" })
  expect(open.mock.calls).toEqual([[post.id], [post.id]])
  expect(remove).not.toHaveBeenCalled()
})

it("keeps separators outside the hover highlight box, activates from symmetric card padding once, and ignores separator clicks", () => {
  const open = vi.fn()
  const cards = posts.slice(0, 3)
  const view = render(createElement(ForumView, {
    forumChannelId: "forum-item-activation", members: [], posts: cards, tag: "All",
    onTagChange: () => {}, onOpenPost: open,
    onScrollRoot: (root: HTMLDivElement | null) => {
      if (root) mockElementGeometry(root, { clientHeight: 751, clientWidth: 390 })
    },
  }))
  const items = Array.from(view.getByTestId(tid.forumPostList).querySelectorAll('[data-slot="community-forum-list-item"]'))
  expect(items).toHaveLength(3)
  for (const [index, item] of items.entries()) {
    const card = item.querySelector(':scope > [data-slot="community-forum-list-card"]') as HTMLElement | null
    const separator = item.querySelector(':scope > [data-slot="separator"]') as HTMLElement | null
    expect(item).not.toHaveClass("has-data-page-swipe-navigation-row:hover:bg-accent/45")
    expect(card).not.toBeNull()
    expect(card).toHaveClass("group/card", "py-[6.6px]", "has-data-page-swipe-navigation-row:hover:bg-accent/45")
    expect(card!.querySelector('[data-slot="separator"]')).toBeNull()
    if (index === 0) {
      expect(separator).toBeNull()
    } else {
      expect(separator).not.toBeNull()
      expect(separator!.nextElementSibling).toBe(card)
    }
  }
  const firstCard = items[0]!.querySelector('[data-slot="community-forum-list-card"]')!
  const secondSeparator = items[1]!.querySelector('[data-slot="separator"]')!
  const secondCard = items[1]!.querySelector('[data-slot="community-forum-list-card"]')!
  fireEvent.click(firstCard)
  fireEvent.click(secondSeparator)
  fireEvent.click(secondCard)
  fireEvent.click(view.getByTestId(tid.forumThreadCard(cards[1].id)))
  expect(open.mock.calls).toEqual([[cards[0].id], [cards[1].id], [cards[1].id]])
})

it("keeps post cards mounted and readable while action permissions settle, then reveals allowed actions without skeleton swaps", () => {
  const cards = posts.slice(0, 3)
  const decisions = new Map<string, boolean | undefined>([[cards[0].id, true], [cards[1].id, undefined], [cards[2].id, undefined]])
  const open = vi.fn()
  const edit = vi.fn()
  const permission = (post: ForumThread) => decisions.get(post.id)
  const node = () => createElement(ForumView, {
    forumChannelId: "forum-pending-actions", members: [], posts: cards, tag: "All",
    onTagChange: () => {}, onOpenPost: open, onEditPostTags: edit, onDeletePost: vi.fn(),
    canEditPostTags: permission, canDeletePost: permission,
    onScrollRoot: (root: HTMLDivElement | null) => {
      if (root) mockElementGeometry(root, { clientHeight: 751, clientWidth: 390 })
    },
  })
  const view = render(node())
  const list = view.getByTestId(tid.forumPostList)
  const items = Array.from(list.querySelectorAll('[data-slot="community-forum-list-item"]'))
  expect(items.map(item => item.querySelectorAll('[data-slot="separator"]').length)).toEqual([0, 1, 1])
  expect(view.container.querySelector('[data-slot="community-forum-post-skeleton"]')).toBeNull()
  const readyPeer = view.getByTestId(tid.forumThreadCard(cards[0].id))
  const card1 = view.getByTestId(tid.forumThreadCard(cards[1].id))
  const card2 = view.getByTestId(tid.forumThreadCard(cards[2].id))
  for (const post of cards.slice(1)) {
    const card = view.getByTestId(tid.forumThreadCard(post.id))
    expect(card).not.toHaveAttribute("aria-busy", "true")
    expect(view.getByTestId(tid.forumThreadTitle(post.id))).toBeInTheDocument()
    expect(card.querySelectorAll("button")).toHaveLength(0)
  }
  decisions.set(cards[1].id, false)
  view.rerender(node())
  expect(view.getByTestId(tid.forumThreadCard(cards[1].id))).toBe(card1)
  expect(card1.querySelectorAll("button")).toHaveLength(0)
  expect(view.getByTestId(tid.forumThreadCard(cards[0].id))).toBe(readyPeer)
  decisions.set(cards[2].id, true)
  view.rerender(node())
  expect(view.getByTestId(tid.forumThreadCard(cards[2].id))).toBe(card2)
  expect(card2.querySelectorAll("button")).toHaveLength(3)
  expect(view.getByTestId(tid.forumThreadCard(cards[1].id))).toBe(card1)
  expect(view.getByTestId(tid.forumThreadCard(cards[0].id))).toBe(readyPeer)
  fireEvent.click(view.getByTestId(tid.forumThreadArchiveBtn(cards[2].id)))
  expect(edit).toHaveBeenCalledWith(cards[2].id, ["archived"])
  expect(open).not.toHaveBeenCalled()
})

it("keeps native forum rows positioned without individual transforms across scrolling and append", () => {
  const onLoadMore = vi.fn()
  const onScrollRoot = (node: HTMLDivElement | null) => {
    if (!node) return
    mockElementGeometry(node, { clientHeight: 751, clientWidth: 390, scrollHeight: 15000 })
    Object.defineProperty(node, "scrollTo", {
      configurable: true,
      value: ({ top = 0 }: ScrollToOptions) => { node.scrollTop = top },
    })
  }
  const props = {
    forumChannelId: "forum-native-layout",
    members: [],
    posts,
    tag: "All",
    hasMore: true,
    onTagChange: () => {},
    onOpenPost: () => {},
    onLoadMore,
    onScrollRoot,
  }
  const view = render(createElement(ForumView, props))
  const root = view.getByTestId(tid.forumPostList)
  const readRows = () => Array.from(root.querySelectorAll<HTMLElement>("[data-index]"))
  expect(view.queryByTestId(tid.forumThreadCard("post-45"))).toBeNull()
  act(() => {
    root.scrollTop = 5900
    root.dispatchEvent(new Event("scroll"))
  })
  const rows = readRows()
  expect(rows.length).toBeGreaterThan(5)
  expect(rows.every(row => row.style.transform === "")).toBe(true)
  expect(Number.parseFloat(rows[0].style.top)).toBeLessThanOrEqual(root.scrollTop)
  const last = rows.at(-1)!
  expect(Number.parseFloat(last.style.top) + last.offsetHeight).toBeGreaterThan(root.scrollTop + root.clientHeight)
  act(() => {
    for (const [callback, nodes] of observers) {
      const entries = [...nodes].filter(node => node.hasAttribute("data-index")).map<ResizeObserverEntry>(node => ({
        target: node,
        borderBoxSize: [{ blockSize: (node as HTMLElement).offsetHeight, inlineSize: 390 }],
        contentBoxSize: [{ blockSize: (node as HTMLElement).offsetHeight, inlineSize: 390 }],
        devicePixelContentBoxSize: [{ blockSize: (node as HTMLElement).offsetHeight, inlineSize: 390 }],
        contentRect: new DOMRect(0, 0, 390, (node as HTMLElement).offsetHeight),
      }))
      if (entries.length) callback(entries, {} as ResizeObserver)
    }
  })
  const previousRows = readRows()
  for (let index = 1; index < previousRows.length; index++) {
    expect(Number.parseFloat(previousRows[index].style.top)).toBe(
      Number.parseFloat(previousRows[index - 1].style.top) + previousRows[index - 1].offsetHeight,
    )
  }
  const positions = previousRows.map(row => row.style.top)
  view.rerender(createElement(ForumView, {
    ...props,
    posts: [...posts, { ...posts[0], id: "post-100", openerMessageId: "opener-100", parentSeq: 0 }],
  }))
  expect(readRows()).toEqual(previousRows)
  expect(readRows().map(row => row.style.top)).toEqual(positions)
  expect(onLoadMore).not.toHaveBeenCalled()
})


function renderUniformForum(clientHeight: number, count = posts.length) {
  rowHeight = () => 128
  const onLoadMore = vi.fn()
  const props = {
    forumChannelId: "forum-native-reserve",
    members: [],
    posts: posts.slice(0, count),
    tag: "All",
    hasMore: true,
    onTagChange: () => {},
    onOpenPost: () => {},
    onLoadMore,
    onScrollRoot: (node: HTMLDivElement | null) => {
      if (!node) return
      mockElementGeometry(node, { clientHeight, clientWidth: 390, scrollHeight: count * 128 })
      Object.defineProperty(node, "scrollTo", {
        configurable: true,
        value: ({ top = 0 }: ScrollToOptions) => { node.scrollTop = top },
      })
    },
  }
  const view = render(createElement(ForumView, props))
  return { view, props, onLoadMore, root: view.getByTestId(tid.forumPostList) }
}

it.each([320, 751])("keeps mounted rows over a %ipx viewport advance before scroll delivery", (height) => {
  const { root, onLoadMore } = renderUniformForum(height)
  const offset = 30 * 128
  for (const direction of [-1, 1]) {
    act(() => {
      root.scrollTop = offset
      root.dispatchEvent(new Event("scroll"))
    })
    const rows = [...root.querySelectorAll<HTMLElement>("[data-index]")]
    expect(rows.length).toBeLessThan(posts.length)
    root.scrollTop = offset + direction * height
    const first = rows[0]
    const last = rows.at(-1)!
    expect(Number.parseFloat(first.style.top)).toBeLessThanOrEqual(root.scrollTop)
    expect(Number.parseFloat(last.style.top) + last.offsetHeight).toBeGreaterThanOrEqual(root.scrollTop + height)
  }
  expect(onLoadMore).not.toHaveBeenCalled()
})

it("triggers cursor pagination directly from the virtualizer's bounded overscan window", () => {
  const { view, props, root, onLoadMore } = renderUniformForum(751, 20)
  expect(onLoadMore).not.toHaveBeenCalled()
  act(() => {
    root.scrollTop = 5 * 128
    root.dispatchEvent(new Event("scroll"))
  })
  expect(view.queryByTestId(tid.forumThreadCard("post-19"))).toBeNull()
  expect(onLoadMore).not.toHaveBeenCalled()
  act(() => {
    root.scrollTop = 6 * 128
    root.dispatchEvent(new Event("scroll"))
  })
  expect(view.queryByTestId(tid.forumThreadCard("post-19"))).not.toBeNull()
  expect(onLoadMore).toHaveBeenCalledTimes(1)
  view.rerender(createElement(ForumView, props))
  expect(onLoadMore).toHaveBeenCalledTimes(1)
})

it("keeps a new Forum instance at the start through hidden mounting and positive-size delivery", () => {
  let visible = false
  rowHeight = () => visible ? 160 : 0
  const writes: number[] = []
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.set(++frameId, callback); return frameId })
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id) })
  const props = {
    forumChannelId: "forum-hidden-return", members: [], posts: posts.slice(0, 15), tag: "All",
    onTagChange: () => {}, onOpenPost: () => {},
    onScrollRoot: (node: HTMLDivElement | null) => {
      if (!node) return
      Object.defineProperties(node, {
        clientWidth: { configurable: true, get: () => visible ? 390 : 0 },
        clientHeight: { configurable: true, get: () => visible ? 751 : 0 },
        scrollHeight: { configurable: true, get: () => visible ? Math.max(node.clientHeight, Number.parseFloat(node.querySelector<HTMLElement>("[data-message-rows]")?.style.height ?? node.querySelector<HTMLElement>("[data-message-list-content]")?.style.height ?? "0") || 0) : 0 },
        scrollTo: { configurable: true, value: ({ top = 0 }: ScrollToOptions) => {
          node.scrollTop = Math.max(0, Math.min(top, node.scrollHeight - node.clientHeight))
          writes.push(node.scrollTop)
        } },
      })
    },
  }
  const enter = () => {
    const view = render(createElement(ForumView, props))
    const root = view.getByTestId(tid.forumPostList)
    visible = true
    for (let pass = 0; pass < 4; pass++) act(() => {
      for (const [callback, nodes] of [...observers]) {
        const entries = [...nodes].map<ResizeObserverEntry>(node => {
          const height = node.hasAttribute("data-index") ? rowHeight(Number((node as HTMLElement).dataset.index)) : 751
          return { target: node, borderBoxSize: [{ blockSize: height, inlineSize: 390 }], contentBoxSize: [{ blockSize: height, inlineSize: 390 }], devicePixelContentBoxSize: [], contentRect: new DOMRect(0, 0, 390, height) }
        })
        if (entries.length) callback(entries, {} as ResizeObserver)
      }
      root.dispatchEvent(new Event("scroll"))
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback(performance.now())
    })
    expect(root.scrollHeight).toBeGreaterThan(root.clientHeight)
    expect(root.scrollTop).toBe(0)
    expect(root.querySelector("[data-index]")).toHaveAttribute("data-index", "0")
    expect(writes.every(offset => offset === 0)).toBe(true)
    return { view, root }
  }
  const first = enter()
  act(() => { first.root.scrollTop = 700; first.root.dispatchEvent(new Event("scroll")) })
  const measuredHeight = first.root.scrollHeight
  act(() => {
    for (const [callback, nodes] of [...observers]) {
      const entries = [...nodes].filter(node => node.hasAttribute("data-index")).map<ResizeObserverEntry>(node => ({
        target: node, borderBoxSize: [{ blockSize: 0, inlineSize: 0 }], contentBoxSize: [{ blockSize: 0, inlineSize: 0 }], devicePixelContentBoxSize: [], contentRect: new DOMRect(),
      }))
      if (entries.length) callback(entries, {} as ResizeObserver)
    }
  })
  expect(first.root.scrollHeight).toBe(measuredHeight)
  expect(first.root.scrollTop).toBe(700)
  first.view.unmount()
  visible = false
  writes.length = 0
  const returned = enter()
  expect(returned.root).not.toBe(first.root)
  returned.view.unmount()
})

it("retains fractional measured items across append and temporarily unmeasurable rows", () => {
  rowHeight = index => index === 0 ? 98.6 : 106.2
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, Number.parseFloat(this.style.top) || 0, 390,
      this.hasAttribute("data-index") ? rowHeight(Number(this.dataset.index)) : this.clientHeight)
  })
  const props = {
    forumChannelId: "forum-fractional", members: [], posts: posts.slice(0, 20), tag: "All",
    onTagChange: () => {}, onOpenPost: () => {},
    onScrollRoot: (node: HTMLDivElement | null) => {
      if (node) mockElementGeometry(node, { clientHeight: 500, clientWidth: 390, scrollHeight: 2100 })
    },
  }
  const view = render(createElement(ForumView, props))
  const root = view.getByTestId(tid.forumPostList)
  const deliver = () => act(() => {
    for (const [callback, nodes] of observers) {
      const entries = [...nodes].filter(node => node.hasAttribute("data-index")).map<ResizeObserverEntry>(node => {
        const size = rowHeight(Number((node as HTMLElement).dataset.index))
        return { target: node, borderBoxSize: [{ blockSize: size, inlineSize: 390 }],
          contentBoxSize: [{ blockSize: size, inlineSize: 390 }], devicePixelContentBoxSize: [],
          contentRect: new DOMRect(0, 0, 390, size) }
      })
      if (entries.length) callback(entries, {} as ResizeObserver)
    }
  })
  deliver()
  const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-index]"))
  expect(rows.length).toBeGreaterThan(8)
  for (const row of rows) {
    const index = Number(row.dataset.index)
    expect(Number.parseFloat(row.style.top)).toBeCloseTo(index === 0 ? 0 : 98.6 + (index - 1) * 106.2, 6)
  }
  const positions = rows.map(row => Number.parseFloat(row.style.top))
  view.rerender(createElement(ForumView, { ...props, posts: posts.slice(0, 21) }))
  deliver()
  for (const [index, row] of rows.entries()) {
    expect(Number.parseFloat(row.style.top)).toBeCloseTo(positions[index]!, 6)
  }
  rowHeight = () => 0
  deliver()
  for (const [index, row] of rows.entries()) {
    expect(Number.parseFloat(row.style.top)).toBeCloseTo(positions[index]!, 6)
  }
})
