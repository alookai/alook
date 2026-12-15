import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { useDeferredMount } from "./use-deferred-mount"

function Harness({ defer, frames }: { defer: boolean; frames?: 1 | 2 }) {
  const { mounted, focusRequested, activateNow } = useDeferredMount(defer, frames)
  return createElement(
    "button",
    {
      type: "button",
      "data-testid": "state",
      "data-mounted": String(mounted),
      "data-focus": String(focusRequested),
      onClick: () => activateNow(true),
    },
    mounted ? "mounted" : "deferred",
  )
}

describe("useDeferredMount", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("mounts immediately when defer is false", () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame")
    render(createElement(Harness, { defer: false }))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
    expect(rafSpy).not.toHaveBeenCalled()
  })

  it("defers across two animation frames and cancels pending frames on unmount", () => {
    const callbacks = new Map<number, FrameRequestCallback>()
    let nextId = 1
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++
      callbacks.set(id, cb)
      return id
    })
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      callbacks.delete(id)
    })

    const view = render(createElement(Harness, { defer: true }))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
    expect(callbacks.size).toBe(1)

    const flushOne = () => {
      const batch = [...callbacks.entries()]
      callbacks.clear()
      for (const [, cb] of batch) cb(performance.now())
    }

    act(flushOne)
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
    expect(callbacks.size).toBe(1)

    act(flushOne)
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
    view.unmount()

    const cancelled = render(createElement(Harness, { defer: true }))
    cancelled.unmount()
    expect(cancelSpy).toHaveBeenCalled()
  })

  it("defers by a single animation frame when frames=1", () => {
    const callbacks = new Map<number, FrameRequestCallback>()
    let nextId = 1
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++
      callbacks.set(id, cb)
      return id
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      callbacks.delete(id)
    })

    render(createElement(Harness, { defer: true, frames: 1 }))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
    expect(callbacks.size).toBe(1)

    act(() => {
      const batch = [...callbacks.entries()]
      callbacks.clear()
      for (const [, cb] of batch) cb(performance.now())
    })
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
    expect(callbacks.size).toBe(0)
  })

  it("activates immediately with focus request when activateNow is called", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    render(createElement(Harness, { defer: true }))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
    fireEvent.click(screen.getByTestId("state"))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
    expect(screen.getByTestId("state")).toHaveAttribute("data-focus", "true")
  })
})
