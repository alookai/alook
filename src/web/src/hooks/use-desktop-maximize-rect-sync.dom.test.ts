import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { useDesktopMaximizeRectSync } from "./use-desktop-maximize-rect-sync"

describe("useDesktopMaximizeRectSync", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ""
  })

  it("observes only direct document.body children, ignores chat subtree mutations, and coalesces overlay/resize updates via rAF", async () => {
    const observedCalls: Array<{ target: Node; options?: MutationObserverInit }> = []
    const origObserve = MutationObserver.prototype.observe
    vi.spyOn(MutationObserver.prototype, "observe").mockImplementation(function (
      this: MutationObserver,
      target: Node,
      options?: MutationObserverInit,
    ) {
      observedCalls.push({ target, options })
      return origObserve.call(this, target, options)
    })

    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    const appRoot = document.createElement("div")
    const button = document.createElement("button")
    appRoot.appendChild(button)
    document.body.appendChild(appRoot)

    const rectSpy = vi.spyOn(button, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 10,
      width: 32,
      height: 28,
      right: 132,
      bottom: 38,
      x: 100,
      y: 10,
      toJSON: () => ({}),
    })
    const reportRect = vi.fn()
    const buttonRef = { current: button }

    const { unmount } = renderHook(() =>
      useDesktopMaximizeRectSync({ enabled: true, buttonRef, reportRect }),
    )

    expect(observedCalls).toEqual([
      { target: document.body, options: { childList: true, subtree: false } },
    ])
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(reportRect).toHaveBeenLastCalledWith({ x: 100, y: 10, width: 32, height: 28 })

    // Deep subtree mutation inside appRoot must NOT trigger observer or getBoundingClientRect.
    rectSpy.mockClear()
    await act(async () => {
      appRoot.appendChild(document.createElement("span"))
      await Promise.resolve()
    })
    expect(rafQueue).toHaveLength(0)
    expect(rectSpy).not.toHaveBeenCalled()

    // Direct body child overlay opens -> schedules single rAF and reports null.
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    await act(async () => {
      document.body.appendChild(dialog)
      await Promise.resolve()
    })
    expect(rafQueue).toHaveLength(1)
    act(() => { rafQueue.shift()!(16) })
    expect(reportRect).toHaveBeenLastCalledWith(null)

    // Overlay closes -> restores rect on next rAF.
    await act(async () => {
      dialog.remove()
      await Promise.resolve()
    })
    act(() => { rafQueue.shift()!(32) })
    expect(reportRect).toHaveBeenLastCalledWith({ x: 100, y: 10, width: 32, height: 28 })

    // Non-overlay direct body child mutation skips getBoundingClientRect when overlay state is unchanged.
    rectSpy.mockClear()
    const nonOverlay = document.createElement("div")
    await act(async () => {
      document.body.appendChild(nonOverlay)
      await Promise.resolve()
    })
    act(() => { rafQueue.shift()!(40) })
    expect(rectSpy).not.toHaveBeenCalled()

    // Window resize re-measures via rAF; zero-sized rect reports null.
    rectSpy.mockClear()
    act(() => { window.dispatchEvent(new Event("resize")) })
    act(() => { rafQueue.shift()!(48) })
    expect(rectSpy).toHaveBeenCalledTimes(1)

    rectSpy.mockReturnValueOnce({
      left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
    })
    act(() => { window.dispatchEvent(new Event("resize")) })
    act(() => { rafQueue.shift()!(64) })
    expect(reportRect).toHaveBeenLastCalledWith(null)

    // Disconnected button reports null without measuring.
    button.remove()
    act(() => { window.dispatchEvent(new Event("resize")) })
    act(() => { rafQueue.shift()!(80) })
    expect(reportRect).toHaveBeenLastCalledWith(null)

    // Pending rAF is cancelled cleanly on unmount.
    act(() => { window.dispatchEvent(new Event("resize")) })
    unmount()
    expect(window.cancelAnimationFrame).toHaveBeenCalled()
    expect(reportRect).toHaveBeenLastCalledWith(null)
  })
})
