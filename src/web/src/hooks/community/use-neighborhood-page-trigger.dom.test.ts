import { createElement, type RefObject } from "react"
import { describe, expect, it, vi } from "vitest"
import type { MessageRequestResult } from "@/lib/community/messages/message-position"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { useNeighborhoodPageTrigger } from "./use-neighborhood-page-trigger"

type Props = Parameters<typeof useNeighborhoodPageTrigger>[0]

function Harness(props: Props) {
  const retry = useNeighborhoodPageTrigger(props)
  return createElement("button", { onClick: retry }, "Retry page")
}

function makeScrollRoot(clientHeight: number, scrollHeight: number): RefObject<HTMLDivElement | null> {
  const root = document.createElement("div")
  Object.defineProperties(root, {
    clientHeight: { value: clientHeight, configurable: true },
    scrollHeight: { value: scrollHeight, configurable: true },
  })
  return { current: root }
}

describe.each(["older", "newer"] as const)("neighborhood page trigger (%s)", (direction) => {
  function fixture(overrides: Partial<Props> = {}) {
    const onLoad = vi.fn()
    const onBeforeLoad = vi.fn()
    const scrollRef = makeScrollRoot(500, 2000)
    const base: Props = {
      scrollRef,
      direction,
      count: 10,
      enabled: true,
      hasMore: true,
      isFetching: false,
      onLoad,
      onBeforeLoad,
      ...overrides,
    }
    const view = render(createElement(Harness, base))
    return {
      base,
      view,
      onLoad,
      onBeforeLoad,
      scrollRef,
      rerender: (next: Partial<Props> = {}) => view.rerender(createElement(Harness, { ...base, ...next })),
    }
  }

  it("loads when ready, runs onBeforeLoad first, and leaves rejected admission retryable", () => {
    const receive = vi.fn()
    const requestKey = {}
    const f = fixture({ requestKey, onBeforeLoad: () => false })
    expect(f.onLoad).not.toHaveBeenCalled()

    const acceptBefore = vi.fn(() => receive)
    f.rerender({ requestKey, onBeforeLoad: acceptBefore })
    expect(f.onLoad).toHaveBeenCalledOnce()
    expect(receive).toHaveBeenCalledOnce()
    expect(acceptBefore.mock.invocationCallOrder[0]).toBeLessThan(f.onLoad.mock.invocationCallOrder[0]!)

    f.rerender({ requestKey, onBeforeLoad: acceptBefore, count: 20, hasMore: false })
    expect(f.onLoad).toHaveBeenCalledOnce()
  })

  it("gates on enabled, hasMore, count, isFetching, and isError", () => {
    const f = fixture({ enabled: false })
    expect(f.onLoad).not.toHaveBeenCalled()

    f.rerender({ enabled: true, hasMore: false })
    expect(f.onLoad).not.toHaveBeenCalled()

    f.rerender({ enabled: true, hasMore: true, count: 0 })
    expect(f.onLoad).not.toHaveBeenCalled()

    f.rerender({ enabled: true, hasMore: true, isFetching: true })
    expect(f.onLoad).not.toHaveBeenCalled()

    f.rerender({ enabled: true, hasMore: true, isError: true })
    expect(f.onLoad).not.toHaveBeenCalled()

    f.rerender({ enabled: true, hasMore: true, isFetching: false, isError: false })
    expect(f.onLoad).toHaveBeenCalledOnce()
  })

  it("fills an underfilled viewport with fillViewport and skips fill when overflowing", () => {
    const fillLoad = vi.fn(() => ({ accepted: true as const, completed: new Promise<MessageRequestResult>(() => {}) }))
    const receive = vi.fn()
    const onBeforeLoad = vi.fn(() => receive)
    const underfilled = fixture({
      scrollRef: makeScrollRoot(500, 420),
      enabled: false,
      hasMore: false,
      onBeforeLoad,
      fillViewport: { window: {}, load: fillLoad },
    })
    expect(fillLoad).toHaveBeenCalledOnce()
    expect(onBeforeLoad).toHaveBeenCalledWith(true)
    expect(underfilled.onLoad).not.toHaveBeenCalled()
    underfilled.view.unmount()

    const fillLoadOverflow = vi.fn(() => ({ accepted: true as const, completed: new Promise<MessageRequestResult>(() => {}) }))
    const overflowing = fixture({
      scrollRef: makeScrollRoot(500, 900),
      enabled: false,
      hasMore: false,
      fillViewport: { window: {}, load: fillLoadOverflow },
    })
    expect(fillLoadOverflow).not.toHaveBeenCalled()
    expect(overflowing.onLoad).not.toHaveBeenCalled()
    overflowing.view.unmount()
  })

  it("deduplicates a pending same-window request and supports manual retry after error", async () => {
    const completions: Array<(result: MessageRequestResult) => void> = []
    const onLoad = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>((resolve) => completions.push(resolve)),
    }))
    const receive = vi.fn()
    const onBeforeLoad = vi.fn(() => receive)
    const requestKey = {}
    const f = fixture({ requestKey, onLoad, onBeforeLoad })
    expect(onLoad).toHaveBeenCalledOnce()

    // While pending on the same window, count changes do not duplicate the request.
    f.rerender({ requestKey, onLoad, onBeforeLoad, count: 12 })
    expect(onLoad).toHaveBeenCalledOnce()

    await act(async () => completions[0]!({ status: "error" }))
    f.rerender({ requestKey, onLoad, onBeforeLoad, isError: true })
    expect(onLoad).toHaveBeenCalledOnce()

    // Manual retry fires once while pending, ignoring double clicks.
    fireEvent.click(f.view.getByRole("button", { name: "Retry page" }))
    fireEvent.click(f.view.getByRole("button", { name: "Retry page" }))
    expect(onLoad).toHaveBeenCalledTimes(2)
    expect(onBeforeLoad).toHaveBeenCalledTimes(2)
    expect(receive).toHaveBeenCalledTimes(2)

    await act(async () => completions[1]!({ status: "success", window: {} }))
    f.rerender({ requestKey, onLoad, onBeforeLoad, isError: false })
    expect(onLoad).toHaveBeenCalledTimes(2)

    // Advancing to a new requestKey admits the next page.
    f.rerender({ requestKey: {}, onLoad, onBeforeLoad, isError: false })
    expect(onLoad).toHaveBeenCalledTimes(3)
  })

  it("performs no further loads after unmount", () => {
    const f = fixture({ enabled: false })
    f.view.unmount()
    expect(f.onLoad).not.toHaveBeenCalled()
  })

  it("clears attempted state when loadPage returns { accepted: false } so retries are never poisoned", async () => {
    let accept = false
    const onLoad = vi.fn(() => (
      accept
        ? { accepted: true as const, completed: new Promise<MessageRequestResult>(() => {}) }
        : { accepted: false as const }
    ))
    const requestKey = {}
    const f = fixture({ requestKey, cursor: "c1", onLoad })
    expect(onLoad).toHaveBeenCalledTimes(1)

    // Next scroll or prop update on the exact same cursor/window retries cleanly (not poisoned).
    accept = true
    await act(async () => {
      f.scrollRef.current!.dispatchEvent(new Event("scroll"))
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })
    expect(onLoad).toHaveBeenCalledTimes(2)
  })

  it("deduplicates by boundary cursor so equal-size maxPages eviction still advances", async () => {
    const completions: Array<(result: MessageRequestResult) => void> = []
    const onLoad = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>((resolve) => completions.push(resolve)),
    }))
    const windowKey = {}
    const f = fixture({ count: 300, cursor: "cursor-1", windowKey, onLoad })
    expect(onLoad).toHaveBeenCalledTimes(1)

    await act(async () => completions[0]!({ status: "success", window: windowKey }))
    // Same cursor & window stays deduped.
    f.rerender({ count: 300, cursor: "cursor-1", windowKey, onLoad })
    expect(onLoad).toHaveBeenCalledTimes(1)

    // Same count (evicted opposite end page of identical size) but cursor advanced -> triggers next page.
    f.rerender({ count: 300, cursor: "cursor-2", windowKey, onLoad })
    expect(onLoad).toHaveBeenCalledTimes(2)
  })

  it("triggers on passive scroll within 2.25 viewports of the edge even when neighborhood flag is false", async () => {
    const root = document.createElement("div")
    let scrollTop = 2500
    Object.defineProperties(root, {
      clientHeight: { value: 500, configurable: true },
      scrollHeight: { value: 6000, configurable: true },
      scrollTop: { get: () => scrollTop, set: (v: number) => { scrollTop = v }, configurable: true },
    })
    const onLoad = vi.fn(() => ({ accepted: true as const, completed: new Promise<MessageRequestResult>(() => {}) }))
    const f = fixture({
      scrollRef: { current: root },
      hasMore: false,
      cursor: "edge-cursor-1",
      windowKey: {},
      onLoad,
    })
    expect(onLoad).not.toHaveBeenCalled()

    // Scroll within 2.25 * 500 = 1125px of the target boundary.
    scrollTop = direction === "older" ? 1100 : 6000 - 500 - 1100
    await act(async () => {
      root.dispatchEvent(new Event("scroll"))
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })
    expect(onLoad).toHaveBeenCalledTimes(1)
    f.view.unmount()
  })

  it("re-checks underfill via ResizeObserver when container height becomes positive or content shrinks", () => {
    const callbacks: ResizeObserverCallback[] = []
    const prevRo = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb) }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
    try {
      const root = document.createElement("div")
      let clientHeight = 0
      let scrollHeight = 800
      Object.defineProperties(root, {
        clientHeight: { get: () => clientHeight, configurable: true },
        scrollHeight: { get: () => scrollHeight, configurable: true },
      })
      const fillLoad = vi.fn(() => ({ accepted: true as const, completed: new Promise<MessageRequestResult>(() => {}) }))
      const f = fixture({
        scrollRef: { current: root },
        enabled: false,
        hasMore: false,
        fillViewport: { window: {}, load: fillLoad },
      })
      expect(fillLoad).not.toHaveBeenCalled()

      // Layout settles with clientHeight=500, still overflowing (800 > 501).
      clientHeight = 500
      act(() => { for (const cb of callbacks) cb([], {} as ResizeObserver) })
      expect(fillLoad).not.toHaveBeenCalled()

      // Measured row heights shrink content under 1 screen (scrollHeight=420 <= 501).
      scrollHeight = 420
      act(() => { for (const cb of callbacks) cb([], {} as ResizeObserver) })
      expect(fillLoad).toHaveBeenCalledTimes(1)
      f.view.unmount()
    } finally {
      globalThis.ResizeObserver = prevRo
    }
  })
})

describe("bidirectional eviction ping-pong protection", () => {
  type DualProps = {
    scrollRef: RefObject<HTMLDivElement | null>
    count: number
    olderHasMore: boolean
    newerHasMore: boolean
    olderCursor: string | null
    newerCursor: string | null
    windowKey: object
    atWindowCapacity: boolean
    headPageKey: string | null
    tailPageKey: string | null
    resetKey?: object
    olderError?: boolean
    newerError?: boolean
    onLoadOlder: () => MessageRequestResult | { accepted: true; completed: Promise<MessageRequestResult> } | { accepted: false }
    onLoadNewer: () => MessageRequestResult | { accepted: true; completed: Promise<MessageRequestResult> } | { accepted: false }
  }

  function DualHarness(props: DualProps) {
    const retryOlder = useNeighborhoodPageTrigger({
      scrollRef: props.scrollRef,
      direction: "older",
      count: props.count,
      enabled: true,
      hasMore: props.olderHasMore,
      oppositeHasMore: props.newerHasMore,
      oppositeCursor: props.newerCursor,
      atWindowCapacity: props.atWindowCapacity,
      headPageKey: props.headPageKey,
      tailPageKey: props.tailPageKey,
      resetKey: props.resetKey,
      isFetching: false,
      isError: props.olderError,
      cursor: props.olderCursor,
      windowKey: props.windowKey,
      onLoad: props.onLoadOlder as () => { accepted: true; completed: Promise<MessageRequestResult> },
    })
    const retryNewer = useNeighborhoodPageTrigger({
      scrollRef: props.scrollRef,
      direction: "newer",
      count: props.count,
      enabled: true,
      hasMore: props.newerHasMore,
      oppositeHasMore: props.olderHasMore,
      oppositeCursor: props.olderCursor,
      atWindowCapacity: props.atWindowCapacity,
      headPageKey: props.headPageKey,
      tailPageKey: props.tailPageKey,
      resetKey: props.resetKey,
      isFetching: false,
      isError: props.newerError,
      cursor: props.newerCursor,
      windowKey: props.windowKey,
      onLoad: props.onLoadNewer as () => { accepted: true; completed: Promise<MessageRequestResult> },
    })
    return createElement(
      "div",
      null,
      createElement("button", { onClick: retryOlder }, "Retry older"),
      createElement("button", { onClick: retryNewer }, "Retry newer"),
    )
  }

  function makeMutableScrollRoot(initial: { clientHeight: number; scrollHeight: number; scrollTop: number }) {
    const root = document.createElement("div")
    const state = { ...initial }
    Object.defineProperties(root, {
      clientHeight: { get: () => state.clientHeight, set: (v: number) => { state.clientHeight = v }, configurable: true },
      scrollHeight: { get: () => state.scrollHeight, set: (v: number) => { state.scrollHeight = v }, configurable: true },
      scrollTop: { get: () => state.scrollTop, set: (v: number) => { state.scrollTop = v }, configurable: true },
    })
    return { root, scrollRef: { current: root } as RefObject<HTMLDivElement | null>, state }
  }

  const flushRaf = () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))

  it("stops ?since= <-> ?cursor= ping-pong on collapsed windows (scrollHeight <= 3.25*H) and only steps on explicit user input", async () => {
    const { root, scrollRef, state } = makeMutableScrollRoot({ clientHeight: 800, scrollHeight: 2000, scrollTop: 1200 })
    const olderCompletions: Array<(r: MessageRequestResult) => void> = []
    const newerCompletions: Array<(r: MessageRequestResult) => void> = []
    const onLoadOlder = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>((resolve) => olderCompletions.push(resolve)),
    }))
    const onLoadNewer = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>((resolve) => newerCompletions.push(resolve)),
    }))
    const w1 = {}
    const base: DualProps = {
      scrollRef,
      count: 400,
      olderHasMore: false,
      newerHasMore: true,
      olderCursor: "c_old_1",
      newerCursor: "c_new_1",
      windowKey: w1,
      atWindowCapacity: true,
      headPageKey: "head-1",
      tailPageKey: "tail-1",
      resetKey: {},
      onLoadOlder,
      onLoadNewer,
    }
    const view = render(createElement(DualHarness, base))
    expect(onLoadOlder).toHaveBeenCalledTimes(0)
    expect(onLoadNewer).toHaveBeenCalledTimes(1)

    const w2 = {}
    await act(async () => { newerCompletions[0]!({ status: "success", window: w2 }) })
    // Evicted oldest page (tailPageKey changed, olderCursor reverted) while folded page added 0 height (scrollHeight stays 2000, scrollTop 1200).
    view.rerender(createElement(DualHarness, {
      ...base,
      olderHasMore: true,
      newerHasMore: true,
      olderCursor: "c_old_reverted",
      newerCursor: "c_new_2",
      windowKey: w2,
      headPageKey: "head-2",
      tailPageKey: "tail-2",
    }))
    expect(onLoadOlder).toHaveBeenCalledTimes(0)
    expect(onLoadNewer).toHaveBeenCalledTimes(1)

    // Deliberate downward wheel at clamped bottom steps newer once without unlocking older.
    await act(async () => {
      root.dispatchEvent(new WheelEvent("wheel", { deltaY: 120 }))
      await flushRaf()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(0)
    expect(onLoadNewer).toHaveBeenCalledTimes(2)

    const w3 = {}
    await act(async () => { newerCompletions[1]!({ status: "success", window: w3 }) })
    view.rerender(createElement(DualHarness, {
      ...base,
      olderHasMore: true,
      newerHasMore: true,
      olderCursor: "c_old_reverted_2",
      newerCursor: "c_new_3",
      windowKey: w3,
      headPageKey: "head-3",
      tailPageKey: "tail-3",
    }))
    expect(onLoadOlder).toHaveBeenCalledTimes(0)
    expect(onLoadNewer).toHaveBeenCalledTimes(2)

    // Scrolling up to top clears older fence and triggers older while keeping newer fenced.
    state.scrollTop = 0
    await act(async () => {
      root.dispatchEvent(new Event("scroll"))
      await flushRaf()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    expect(onLoadNewer).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it("blocks automatic eviction when both boundary pages fit in one viewport and allows single-step touch drags", async () => {
    const { root, scrollRef } = makeMutableScrollRoot({ clientHeight: 800, scrollHeight: 800, scrollTop: 0 })
    const newerCompletions: Array<(r: MessageRequestResult) => void> = []
    const onLoadOlder = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>(() => {}),
    }))
    const onLoadNewer = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>((resolve) => newerCompletions.push(resolve)),
    }))
    const w1 = {}
    const base: DualProps = {
      scrollRef,
      count: 400,
      olderHasMore: true,
      newerHasMore: true,
      olderCursor: "c_old_1",
      newerCursor: "c_new_1",
      windowKey: w1,
      atWindowCapacity: true,
      headPageKey: "head-1",
      tailPageKey: "tail-1",
      resetKey: {},
      onLoadOlder,
      onLoadNewer,
    }
    const view = render(createElement(DualHarness, base))
    expect(onLoadOlder).toHaveBeenCalledTimes(0)
    expect(onLoadNewer).toHaveBeenCalledTimes(0)

    // Touch drag upward (finger moves up = scroll down toward newer) triggers one newer fetch only.
    await act(async () => {
      fireEvent.touchStart(root, { touches: [{ clientY: 400 }] })
      fireEvent.touchMove(root, { touches: [{ clientY: 360 }] })
      fireEvent.touchEnd(root, { touches: [] })
      await flushRaf()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(0)
    expect(onLoadNewer).toHaveBeenCalledTimes(1)

    const w2 = {}
    await act(async () => { newerCompletions[0]!({ status: "success", window: w2 }) })
    view.rerender(createElement(DualHarness, {
      ...base,
      olderCursor: "c_old_2",
      newerCursor: "c_new_2",
      windowKey: w2,
      headPageKey: "head-2",
      tailPageKey: "tail-2",
    }))
    expect(onLoadOlder).toHaveBeenCalledTimes(0)
    expect(onLoadNewer).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("keeps lookahead disjoint on tall viewports (scrollHeight <= 5.5*H) and preserves normal 2.25*H prefetch on tall content", async () => {
    const { root, scrollRef, state } = makeMutableScrollRoot({ clientHeight: 2000, scrollHeight: 9000, scrollTop: 2500 })
    const olderCompletions: Array<(r: MessageRequestResult) => void> = []
    const onLoadOlder = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>((resolve) => olderCompletions.push(resolve)),
    }))
    const onLoadNewer = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>(() => {}),
    }))
    const w1 = {}
    const base: DualProps = {
      scrollRef,
      count: 400,
      olderHasMore: false,
      newerHasMore: false,
      olderCursor: "c_old_1",
      newerCursor: "c_new_1",
      windowKey: w1,
      atWindowCapacity: true,
      headPageKey: "head-1",
      tailPageKey: "tail-1",
      resetKey: {},
      onLoadOlder,
      onLoadNewer,
    }
    // maxScroll = 7000, disjoint lookahead = min(4500, 3499) = 3499 -> older (2500 <= 3499) fires, newer (4500 > 3499) does not.
    const view = render(createElement(DualHarness, base))
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    expect(onLoadNewer).toHaveBeenCalledTimes(0)

    // Prepend + eviction anchors scrollTop to 4500 (edgeDist grew 2500 -> 4500); distToEnd becomes 2500 <= 3499, but newer stays fenced.
    state.scrollTop = 4500
    const w2 = {}
    await act(async () => { olderCompletions[0]!({ status: "success", window: w2 }) })
    view.rerender(createElement(DualHarness, {
      ...base,
      olderCursor: "c_old_2",
      newerCursor: "c_new_reverted",
      windowKey: w2,
      headPageKey: "head-2",
      tailPageKey: "tail-2",
    }))
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    expect(onLoadNewer).toHaveBeenCalledTimes(0)

    // User scrolls downward -> clears newer fence and prefetches newer cleanly.
    state.scrollTop = 5000
    await act(async () => {
      root.dispatchEvent(new Event("scroll"))
      await flushRaf()
    })
    expect(onLoadNewer).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("preserves full 2.25*H prefetch on normal-density 8-page windows and allows manual retry or resetKey to clear fences", async () => {
    const { root, scrollRef, state } = makeMutableScrollRoot({ clientHeight: 800, scrollHeight: 24000, scrollTop: 1800 })
    const olderCompletions: Array<(r: MessageRequestResult) => void> = []
    const onLoadOlder = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>((resolve) => olderCompletions.push(resolve)),
    }))
    const onLoadNewer = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>(() => {}),
    }))
    const w1 = {}
    const base: DualProps = {
      scrollRef,
      count: 400,
      olderHasMore: false,
      newerHasMore: false,
      olderCursor: "c_old_1",
      newerCursor: "c_new_1",
      windowKey: w1,
      atWindowCapacity: true,
      headPageKey: "head-1",
      tailPageKey: "tail-1",
      resetKey: {},
      onLoadOlder,
      onLoadNewer,
    }
    // 1800 === 2.25 * 800, maxScroll/2 = 11600 >> 1800 -> full 2.25*H prefetch fires immediately.
    const view = render(createElement(DualHarness, base))
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    expect(onLoadNewer).toHaveBeenCalledTimes(0)

    // Anchor shifts scrollTop from 1800 -> 5300 (progress made, so older stays unfenced).
    state.scrollTop = 5300
    const w2 = {}
    await act(async () => { olderCompletions[0]!({ status: "success", window: w2 }) })
    view.rerender(createElement(DualHarness, {
      ...base,
      olderCursor: "c_old_2",
      newerCursor: "c_new_2",
      windowKey: w2,
      headPageKey: "head-2",
      tailPageKey: "tail-2",
    }))
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    // Scrolling back up to 1700 triggers next older page seamlessly.
    state.scrollTop = 1700
    await act(async () => {
      root.dispatchEvent(new Event("scroll"))
      await flushRaf()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(2)

    // Manual retry on newer bypasses fence when newer is at boundary and in error state.
    view.rerender(createElement(DualHarness, {
      ...base,
      olderCursor: "c_old_2",
      newerCursor: "c_new_2",
      newerHasMore: true,
      windowKey: w2,
      headPageKey: "head-2",
      tailPageKey: "tail-2",
      newerError: true,
    }))
    fireEvent.click(view.getByRole("button", { name: "Retry newer" }))
    expect(onLoadNewer).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it.each([
    { name: "collapsed non-scrollable window (scrollHeight <= clientHeight)", clientHeight: 800, scrollHeight: 800, scrollTop: 0, olderHasMore: true },
    { name: "tall viewport at physical bottom (scrollHeight <= 3.25*H)", clientHeight: 2600, scrollHeight: 3600, scrollTop: 1000, olderHasMore: false },
    { name: "tall viewport at physical bottom with oldest page intersecting viewport", clientHeight: 2600, scrollHeight: 3600, scrollTop: 1000, olderHasMore: true },
  ])("does not auto-evict Page 1 on 8-page landing when oppositeHasMore is false: $name", async ({ clientHeight, scrollHeight, scrollTop, olderHasMore }) => {
    const { root, scrollRef, state } = makeMutableScrollRoot({ clientHeight, scrollHeight, scrollTop })
    const onLoadOlder = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>(() => {}),
    }))
    const onLoadNewer = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>(() => {}),
    }))
    const w1 = {}
    const base: DualProps = {
      scrollRef,
      count: 400,
      olderHasMore,
      newerHasMore: false,
      olderCursor: "c_old_8",
      newerCursor: null,
      windowKey: w1,
      atWindowCapacity: true,
      headPageKey: "head-newest",
      tailPageKey: "tail-8",
      resetKey: {},
      onLoadOlder,
      onLoadNewer,
    }
    const view = render(createElement(DualHarness, base))
    expect(onLoadOlder).toHaveBeenCalledTimes(0)
    expect(onLoadNewer).toHaveBeenCalledTimes(0)

    // Deliberate upward user scroll/wheel still loads older cleanly.
    if (scrollHeight > clientHeight + 1) {
      state.scrollTop = 200
      await act(async () => {
        root.dispatchEvent(new Event("scroll"))
        await flushRaf()
      })
    } else {
      await act(async () => {
        root.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }))
        await flushRaf()
      })
    }
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("does not falsely fence older when a live WS update mutates windowKey while fetchOlder is in flight", async () => {
    const { root, scrollRef, state } = makeMutableScrollRoot({ clientHeight: 800, scrollHeight: 24000, scrollTop: 1700 })
    const olderCompletions: Array<(r: MessageRequestResult) => void> = []
    const onLoadOlder = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>((resolve) => olderCompletions.push(resolve)),
    }))
    const onLoadNewer = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>(() => {}),
    }))
    const w8 = {}
    const base: DualProps = {
      scrollRef,
      count: 400,
      olderHasMore: false,
      newerHasMore: false,
      olderCursor: "c_old_8",
      newerCursor: null,
      windowKey: w8,
      atWindowCapacity: true,
      headPageKey: "head-newest",
      tailPageKey: "tail-8",
      resetKey: {},
      onLoadOlder,
      onLoadNewer,
    }
    const view = render(createElement(DualHarness, base))
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    // Live WS append mints a fresh windowKey while fetchOlder is still in flight (headPageKey unchanged, scrollTop still 1700).
    const w8Ws = {}
    view.rerender(createElement(DualHarness, {
      ...base,
      count: 401,
      windowKey: w8Ws,
    }))
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    // Now fetchOlder completes, evicting head-newest -> head-evicted and anchoring scrollTop 1700 -> 5200.
    state.scrollTop = 5200
    const w9 = {}
    await act(async () => { olderCompletions[0]!({ status: "success", window: w9 }) })
    view.rerender(createElement(DualHarness, {
      ...base,
      count: 400,
      olderCursor: "c_old_9",
      newerCursor: "c_new_evicted",
      windowKey: w9,
      headPageKey: "head-evicted",
      tailPageKey: "tail-9",
    }))
    expect(onLoadNewer).toHaveBeenCalledTimes(0)

    // Because older made scroll progress (5200 > 1700 + 1), older must NOT be fenced on next upward scroll.
    state.scrollTop = 1600
    await act(async () => {
      root.dispatchEvent(new Event("scroll"))
      await flushRaf()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(2)
    expect(onLoadNewer).toHaveBeenCalledTimes(0)
    view.unmount()
  })

  it("skips unsettled-jump DOM queries while scrolling mid-list, still prefetches near edge when hasMore is false, and stays inert when disabled", async () => {
    const { root, scrollRef, state } = makeMutableScrollRoot({ clientHeight: 500, scrollHeight: 12000, scrollTop: 6000 })
    const row = document.createElement("div")
    row.dataset.msgId = "m-mid"
    root.appendChild(row)
    const querySpy = vi.spyOn(root, "querySelectorAll")
    const rectSpy = vi.spyOn(root, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 400,
      width: 400,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 160,
      left: 0,
      right: 400,
      width: 400,
      height: 60,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    } as DOMRect)

    const onLoad = vi.fn(() => ({
      accepted: true as const,
      completed: new Promise<MessageRequestResult>(() => {}),
    }))
    const baseProps: Props = {
      scrollRef,
      direction: "older",
      count: 400,
      enabled: true,
      hasMore: false,
      cursor: "c_old_edge",
      windowKey: {},
      isFetching: false,
      onLoad,
    }
    const view = render(createElement(Harness, baseProps))
    querySpy.mockClear()
    rectSpy.mockClear()

    // Mid-list scroll far from edge: 0 loads, 0 [data-msg-id] scans, 0 viewport rect reads.
    state.scrollTop = 5800
    await act(async () => {
      root.dispatchEvent(new Event("scroll"))
      await flushRaf()
    })
    expect(onLoad).not.toHaveBeenCalled()
    expect(querySpy.mock.calls.filter(([sel]) => sel === "[data-msg-id]")).toHaveLength(0)
    expect(rectSpy).not.toHaveBeenCalled()

    // Disabled near edge: 0 loads and 0 DOM scans.
    view.rerender(createElement(Harness, { ...baseProps, enabled: false }))
    state.scrollTop = 200
    await act(async () => {
      root.dispatchEvent(new Event("scroll"))
      await flushRaf()
    })
    expect(onLoad).not.toHaveBeenCalled()
    expect(rectSpy).not.toHaveBeenCalled()

    // Re-enabled within 2.25 viewports of edge with hasMore: false + edgeCursor -> prefetches cleanly.
    view.rerender(createElement(Harness, { ...baseProps, enabled: true }))
    state.scrollTop = 180
    await act(async () => {
      root.dispatchEvent(new Event("scroll"))
      await flushRaf()
    })
    expect(onLoad).toHaveBeenCalledOnce()
    view.unmount()
  })
})
