import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  createPortal: vi.fn(),
  nextScrollTop: vi.fn(),
}))

vi.mock("react-dom", async (importOriginal) => ({
  ...await importOriginal<typeof import("react-dom")>(),
  createPortal: (...args: unknown[]) => mocks.createPortal(...args),
}))
vi.mock("@/lib/community/popup-scroll", () => ({
  nextListScrollTop: (...args: unknown[]) => mocks.nextScrollTop(...args),
}))
vi.mock("../../community-avatar", () => ({
  Avatar: ({ className, dim, presence }: Record<string, unknown>) =>
    createElement("span", {
      className,
      "data-avatar": "",
      "data-dim": String(Boolean(dim)),
      "data-presence": presence ? String(presence) : undefined,
    }),
}))
vi.mock("../../channels/channel-icon", () => ({
  ChannelIcon: (props: Record<string, unknown>) =>
    createElement("span", { ...props, "data-channel-icon": "" }),
}))

import {
  ChannelRefList,
  CommunityMentionList,
} from "./composer-suggestion-popups"
import {
  EMPTY_CHANNEL_REF_STATE,
  type ChannelRefPopupState,
} from "@/lib/community/messages/channel-ref-extension"
import {
  EMPTY_MENTION_STATE,
  type MentionPopupState,
} from "@/lib/community/messages/mention-extension"

function rect(top: number, left = 40): DOMRect {
  return {
    top,
    bottom: top + 16,
    left,
    right: left + 4,
    width: 4,
    height: 16,
    x: left,
    y: top,
    toJSON() {},
  }
}

const EVERYONE_ITEM = { kind: "everyone", id: "everyone", label: "everyone" } as const

function makeMemberItem(
  id: string,
  name: string,
  discriminator = "0001",
  status: "online" | "offline" = "online",
): MentionPopupState["items"][number] {
  return {
    kind: "member",
    id,
    userId: `u-${id}`,
    label: `${name}#${discriminator}`,
    name,
    discriminator,
    avatar: name[0] ?? "M",
    status,
  }
}

const makeMemberItems = (count: number): MentionPopupState["items"] =>
  Array.from({ length: count }, (_, i) => makeMemberItem(`member-${i}`, `Member${i}`))

function makeChannelItem(id: string, name: string, server = 1): ChannelRefPopupState["items"][number] {
  return {
    id,
    name,
    serverId: `server-${server}`,
    serverName: server === 1 ? "One" : "Two",
    serverDiscriminator: `000${server}`,
  }
}

function makeMentionState(overrides: Partial<MentionPopupState> = {}): MentionPopupState {
  return {
    items: [EVERYONE_ITEM],
    query: "",
    selectedIndex: 0,
    command: vi.fn(),
    getRect: () => rect(500),
    ...overrides,
  }
}

function makeChannelState(overrides: Partial<ChannelRefPopupState> = {}): ChannelRefPopupState {
  return {
    items: [makeChannelItem("channel-1", "general")],
    selectedIndex: 0,
    command: vi.fn(),
    getRect: () => rect(500),
    ...overrides,
  }
}

const mentionEl = (
  state: MentionPopupState,
  extra?: Partial<Parameters<typeof CommunityMentionList>[0]>,
) => createElement(CommunityMentionList, { state, presentation: { status: "ready" }, ...extra })

describe("Composer suggestion popups", () => {
  let listScrollTop = 10
  const descriptors = new Map<string, PropertyDescriptor | undefined>()

  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 })
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 })
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: undefined,
      writable: true,
    })
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0)
      return 1
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined)
    mocks.createPortal.mockReset()
    mocks.createPortal.mockImplementation((node) => node)
    mocks.nextScrollTop.mockReset()
    mocks.nextScrollTop.mockReturnValue(77)
    listScrollTop = 10
    for (const property of ["clientHeight", "scrollTop", "offsetTop", "offsetHeight"]) {
      descriptors.set(property, Object.getOwnPropertyDescriptor(HTMLElement.prototype, property))
    }
    const isList = (element: HTMLElement) => element.className.includes("overflow-y-auto")
    Object.defineProperties(HTMLElement.prototype, {
      clientHeight: { configurable: true, get() { return isList(this) ? 100 : 0 } },
      scrollTop: {
        configurable: true,
        get() { return isList(this) ? listScrollTop : 0 },
        set(value: number) { if (isList(this)) listScrollTop = value },
      },
      offsetTop: { configurable: true, get() { return this.getAttribute("aria-selected") === "true" ? 150 : 0 } },
      offsetHeight: { configurable: true, get() { return this.getAttribute("aria-selected") === "true" ? 20 : 0 } },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    for (const [property, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, property, descriptor)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[property]
    }
    descriptors.clear()
  })

  it("loads mention continuations only at the popup edge and retires queued callbacks", () => {
    const observers: Array<{
      callback: IntersectionObserverCallback
      options?: IntersectionObserverInit
      observe: ReturnType<typeof vi.fn>
      disconnect: ReturnType<typeof vi.fn>
    }> = []
    class Observer {
      observe = vi.fn()
      disconnect = vi.fn()
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observers.push({ callback, options, observe: this.observe, disconnect: this.disconnect })
      }
    }
    vi.stubGlobal("IntersectionObserver", Observer)
    const loadMore = vi.fn()
    const retry = vi.fn()
    const state = makeMentionState({ getRect: () => rect(120) })
    const pagination = { loading: false, failed: false, hasMore: true, loadMore, retry }
    const view = render(mentionEl(state, { pagination }))
    const edge = observers.at(-1)!
    expect(loadMore).not.toHaveBeenCalled()
    expect(edge.options?.root).toBe(view.container.querySelector(".overflow-y-auto"))
    expect(edge.observe).toHaveBeenCalledOnce()
    act(() => edge.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(loadMore).toHaveBeenCalledOnce()
    view.rerender(mentionEl(state, { presentation: { status: "loading-more" }, pagination: { ...pagination, loadingMore: true } }))
    expect(edge.disconnect).toHaveBeenCalled()
    act(() => edge.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(loadMore).toHaveBeenCalledOnce()
    view.rerender(mentionEl(state, { presentation: { status: "error" }, pagination: { ...pagination, failed: true } }))
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(retry).toHaveBeenCalledOnce()
    view.unmount()
    vi.unstubAllGlobals()
  })

  it("self-nulls while closed and preserves viewport placement", async () => {
    const mention = render(mentionEl(EMPTY_MENTION_STATE))
    const channel = render(createElement(ChannelRefList, { state: EMPTY_CHANNEL_REF_STATE }))
    expect(mention.container).toBeEmptyDOMElement()
    expect(channel.container).toBeEmptyDOMElement()
    expect(mocks.createPortal).not.toHaveBeenCalled()

    mention.rerender(mentionEl(makeMentionState()))
    expect(mention.container).not.toBeEmptyDOMElement()
    expect(mocks.createPortal).toHaveBeenLastCalledWith(expect.anything(), document.body)
  })

  it("projects mention and channel popups through the same add-once viewport geometry", async () => {
    Object.assign(window, {
      visualViewport: {
        offsetTop: 100,
        offsetLeft: 20,
        width: 320,
        height: 500,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })
    const mention = render(mentionEl(makeMentionState({ getRect: () => rect(400) })))
    const channel = render(createElement(ChannelRefList, { state: makeChannelState({ getRect: () => rect(400) }) }))

    const expectedProjection = expect.objectContaining({
      left: "60px",
      top: "496px",
      transform: "translateY(-100%)",
    })
    expect(mention.container.querySelector<HTMLElement>('[data-testid="community-mention-popup"]')?.style)
      .toMatchObject(expectedProjection)
    expect(channel.container.querySelector<HTMLElement>('[data-testid="community-channel-ref-popup"]')?.style)
      .toMatchObject(expectedProjection)
  })

  it("renders virtual/member rows in order and selects on mousedown", async () => {
    const command = vi.fn()
    const renderer = render(mentionEl(makeMentionState({
      items: [EVERYONE_ITEM, makeMemberItem("member-1", "Ada")],
      selectedIndex: 1,
      command,
    })))
    expect(mocks.createPortal).toHaveBeenCalledWith(expect.anything(), document.body)
    expect(mocks.nextScrollTop).toHaveBeenCalledWith(10, 100, 150, 20)
    expect(listScrollTop).toBe(77)
    const text = renderer.container.textContent ?? ""
    expect(text.indexOf("@everyone")).toBeLessThan(text.indexOf("Members"))
    expect(text).toContain("Ada")
    expect(renderer.container.querySelector('[class*="tracking-wide"]')?.textContent).toBe("#0001")
    expect(text).toContain("Notify everyone")

    const selected = renderer.container.querySelector<HTMLButtonElement>('button[aria-selected="true"]')!
    expect(selected.title).toBe("Ada#0001")
    expect(selected.querySelectorAll("[data-suggestion-icon]")).toHaveLength(1)
    expect(selected.querySelector("[data-suggestion-label]")?.textContent).toBe("Ada")
    expect(selected.querySelector("[data-suggestion-discriminator]")?.textContent).toBe("#0001")
    const virtual = renderer.container.querySelectorAll("button")[0]!
    expect(virtual.title).toBe("@everyone")
    expect(virtual.textContent).toContain("Notify everyone")
    const mouseDownEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    selected.dispatchEvent(mouseDownEvent)
    expect(mouseDownEvent.defaultPrevented).toBe(true)
    expect(command).not.toHaveBeenCalled()
    fireEvent.click(selected)
    expect(command).toHaveBeenCalledWith({ id: "member-1", label: "Ada#0001" })
  })

  it("keeps one anchored frame for loading, empty, error, and loading-more", async () => {
    const state = makeMentionState({ items: [], query: "ada" })
    const renderer = render(mentionEl(state, { presentation: { status: "loading" } }))
    const loadingStatus = renderer.container.querySelector('[data-state="loading"]')!
    expect(loadingStatus).toHaveAttribute("role", "status")
    expect(loadingStatus).toHaveAttribute("aria-busy", "true")
    expect(loadingStatus.textContent).toBe("Loading members…")
    expect(loadingStatus.querySelector(".sr-only")).toHaveTextContent("Loading members…")
    expect(loadingStatus.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(4)

    for (const [status, label] of [
      ["empty", "No matching members"],
      ["error", "Couldn’t load members"],
      ["loading-more", "Loading members…"],
    ] as const) {
      renderer.rerender(mentionEl(state, { presentation: { status } }))
      const statusNode = renderer.container.querySelector(`[data-state="${status}"]`)!
      expect(statusNode.textContent).toBe(label)
      if (status === "loading-more") {
        expect(statusNode.querySelector(".sr-only")).toHaveTextContent(label)
        expect(statusNode.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(2)
      } else {
        expect(statusNode.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)
      }
    }
  })

  it("keeps one anchored channel frame for loading, empty, and error", async () => {
    const state = makeChannelState({ items: [] })
    const renderer = render(createElement(ChannelRefList, { state, presentation: { status: "loading" } }))
    expect(renderer.container.querySelector('[data-testid="community-channel-ref-popup"]')).not.toBeNull()
    const channelLoading = renderer.container.querySelector('[data-testid="community-channel-ref-status"][data-state="loading"]')!
    expect(channelLoading).toHaveAttribute("role", "status")
    expect(channelLoading.textContent).toBe("Loading channels…")
    expect(channelLoading.querySelector(".sr-only")).toHaveTextContent("Loading channels…")
    expect(channelLoading.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(4)

    for (const [status, label] of [
      ["empty", "No matching channels"],
      ["error", "Couldn’t load channels"],
    ] as const) {
      renderer.rerender(createElement(ChannelRefList, { state, presentation: { status } }))
      expect(renderer.container.querySelector(`[data-testid="community-channel-ref-status"][data-state="${status}"]`)?.textContent)
        .toBe(label)
    }

    renderer.rerender(createElement(ChannelRefList, { state }))
    expect(renderer.container).toBeEmptyDOMElement()
  })

  it("adds server prefixes only for cross-server channel results", async () => {
    const command = vi.fn()
    const ch1 = makeChannelItem("channel-1", "general", 1)
    const ch2 = makeChannelItem("channel-2", "random", 2)
    const state = makeChannelState({ items: [ch1, ch2], command })
    const renderer = render(createElement(ChannelRefList, { state }))
    const prefixes = [...renderer.container.querySelectorAll('span[class="text-muted-foreground"]')]
      .map((node) => [...node.childNodes].map((child) => child.textContent))
    expect(prefixes).toEqual([["One", " / "], ["Two", " / "]])

    const first = renderer.container.querySelectorAll("button")[0]!
    expect(first.getAttribute("data-testid")).toBe("community-channel-ref-option-channel-1")
    expect(first.title).toBe("One / general")
    expect(first.querySelector("[data-suggestion-icon]")).not.toBeNull()
    expect(first.querySelector("[data-suggestion-label]")?.textContent).toContain("general")
    const mouseDownEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    first.dispatchEvent(mouseDownEvent)
    expect(mouseDownEvent.defaultPrevented).toBe(true)
    expect(command).not.toHaveBeenCalled()
    fireEvent.click(first)
    expect(command).toHaveBeenCalledWith({
      id: "channel-1",
      label: "general",
      serverId: "server-1",
      serverName: "One",
      serverDiscriminator: "0001",
    })

    const sameServerState = { ...state, items: [ch1, makeChannelItem("channel-2", "random", 1)] }
    renderer.rerender(createElement(ChannelRefList, { state: sameServerState }))
    expect(renderer.container.querySelectorAll('span[class="text-muted-foreground"]')).toHaveLength(0)

    // Cross-server directories (DM / Work Thread pass `presentation`) always retain the
    // server prefix even when a `/server` query narrows results down to one server.
    renderer.rerender(createElement(ChannelRefList, { state: sameServerState, presentation: { status: "ready" } }))
    expect([...renderer.container.querySelectorAll('span[class="text-muted-foreground"]')].map((n) => n.textContent))
      .toEqual(["One / ", "One / "])
  })

  it("virtualizes large mention candidate lists into a bounded option window", () => {
    const view = render(mentionEl(makeMentionState({ items: makeMemberItems(500) })))
    const renderedOptions = view.container.querySelectorAll('[role="option"]')
    expect(renderedOptions.length).toBeGreaterThan(0)
    expect(renderedOptions.length).toBeLessThan(40)
  })

  it("scrolls virtualized mention and channel lists downward using virtualizer offsets instead of button offsetTop", async () => {
    const { nextListScrollTop: realNextListScrollTop } = await vi.importActual<typeof import("@/lib/community/popup-scroll")>("@/lib/community/popup-scroll")
    mocks.nextScrollTop.mockImplementation((...args: Parameters<typeof realNextListScrollTop>) =>
      realNextListScrollTop(...args))
    // Mirror real browser geometry inside `position: absolute; transform: translateY(...)`
    // wrappers where each row button's own offsetTop is 0.
    Object.defineProperty(HTMLElement.prototype, "offsetTop", { configurable: true, get() { return 0 } })

    const assertScrollAdvances = (
      renderAt: (selectedIndex: number) => ReturnType<typeof render>,
      rerenderAt: (view: ReturnType<typeof render>, selectedIndex: number) => void,
      expectedFinalTop: number,
    ) => {
      listScrollTop = 0
      const view = renderAt(0)
      expect(listScrollTop).toBe(0)
      let previousTop = listScrollTop
      for (const selectedIndex of [3, 6, 12]) {
        rerenderAt(view, selectedIndex)
        expect(listScrollTop).toBeGreaterThan(previousTop)
        previousTop = listScrollTop
      }
      expect(listScrollTop).toBe(expectedFinalTop)
      view.unmount()
    }

    const mentionItems = makeMemberItems(300)
    // Index 12 at 40px rows starts at 480, ends at 520; with clientHeight=100 and margin=4 => 424.
    assertScrollAdvances(
      (selectedIndex) => render(mentionEl(makeMentionState({ items: mentionItems, selectedIndex }))),
      (view, selectedIndex) => view.rerender(mentionEl(makeMentionState({ items: mentionItems, selectedIndex }))),
      424,
    )

    const channelItems = Array.from({ length: 300 }, (_, i) => makeChannelItem(`channel-${i}`, `room-${i}`))
    // Index 12 at 36px rows starts at 432, ends at 468; with clientHeight=100 and margin=4 => 372.
    assertScrollAdvances(
      (selectedIndex) => render(createElement(ChannelRefList, { state: makeChannelState({ items: channelItems, selectedIndex }) })),
      (view, selectedIndex) =>
        view.rerender(createElement(ChannelRefList, { state: makeChannelState({ items: channelItems, selectedIndex }) })),
      372,
    )
  })

  it("does not snap scrollTop back to the selected top item when pagination appends more mention candidates", () => {
    const getRect = () => rect(500)
    const command = vi.fn()
    const view = render(mentionEl(makeMentionState({ items: makeMemberItems(8), command, getRect })))
    mocks.nextScrollTop.mockClear()
    listScrollTop = 180

    view.rerender(mentionEl(makeMentionState({ items: makeMemberItems(12), command, getRect })))
    expect(mocks.nextScrollTop).not.toHaveBeenCalled()
    expect(listScrollTop).toBe(180)
    expect(view.container.querySelectorAll('[role="option"]')).toHaveLength(12)
    view.unmount()
  })

  it("shows Offline indicator and dims avatar only for offline members (humans and bots), hiding it for online members", () => {
    const view = render(mentionEl(makeMentionState({
      items: [
        EVERYONE_ITEM,
        makeMemberItem("human-online", "Alice", "0001", "online"),
        makeMemberItem("human-offline", "Bob", "0002", "offline"),
        makeMemberItem("bot-online", "Jarvis", "9866", "online"),
        makeMemberItem("bot-offline", "abra", "4242", "offline"),
      ],
      getRect: () => rect(240),
    })))

    expect(view.queryByTestId("community-mention-option-offline-human-online")).toBeNull()
    expect(view.queryByTestId("community-mention-option-offline-bot-online")).toBeNull()
    expect(view.getByTestId("community-mention-option-offline-human-offline")).toHaveTextContent("Offline")
    expect(view.getByTestId("community-mention-option-offline-bot-offline")).toHaveTextContent("Offline")

    const onlineAvatar = view.getByTestId("community-mention-option-human-online").querySelector("[data-avatar]")
    const offlineAvatar = view.getByTestId("community-mention-option-bot-offline").querySelector("[data-avatar]")
    expect(onlineAvatar).toHaveAttribute("data-dim", "false")
    expect(offlineAvatar).toHaveAttribute("data-dim", "true")
    view.unmount()
  })

  it("renders a Retry button on ChannelRefList error state and invokes onRetry without stealing focus", () => {
    const onRetry = vi.fn()
    const view = render(createElement(ChannelRefList, {
      state: makeChannelState({ items: [], getRect: () => rect(300) }),
      presentation: { status: "error" },
      onRetry,
    }))
    const retryButton = view.getByRole("button", { name: "Retry" })
    const mouseDownEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    retryButton.dispatchEvent(mouseDownEvent)
    expect(mouseDownEvent.defaultPrevented).toBe(true)
    retryButton.click()
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(view.getByTestId("community-channel-ref-status")).toHaveAttribute("data-state", "error")
    view.unmount()
  })
})
