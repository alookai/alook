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
