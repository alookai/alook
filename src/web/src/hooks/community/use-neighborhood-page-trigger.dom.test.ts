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
})
