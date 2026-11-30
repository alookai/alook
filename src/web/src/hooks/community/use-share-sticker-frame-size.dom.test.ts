import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { useShareStickerFrameSize } from "./use-share-sticker-frame-size"

describe("useShareStickerFrameSize", () => {
  afterEach(() => {
    document.documentElement.classList.remove("dark")
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("measures target dimensions and theme on mount, resize, and ResizeObserver, then cleans up", () => {
    let observerCallback: ResizeObserverCallback | null = null
    const observe = vi.fn()
    const disconnect = vi.fn()
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observerCallback = callback
      }
      observe = observe
      disconnect = disconnect
      unobserve = vi.fn()
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver)

    let pendingRaf: FrameRequestCallback | null = null
    const cancelRaf = vi.fn()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      pendingRaf = cb
      return 42
    })
    vi.stubGlobal("cancelAnimationFrame", cancelRaf)

    const node = document.createElement("div")
    let width = 420
    let height = 180
    Object.defineProperty(node, "offsetWidth", { get: () => width, configurable: true })
    Object.defineProperty(node, "offsetHeight", { get: () => height, configurable: true })
    Object.defineProperty(node, "scrollHeight", { get: () => height, configurable: true })
    document.body.appendChild(node)

    const ref = { current: node }
    const { result, unmount } = renderHook(() => useShareStickerFrameSize(ref))

    expect(result.current).toEqual({ width: 640, height: 220, dark: false })
    expect(observe).toHaveBeenCalledWith(node)

    act(() => {
      pendingRaf?.(0)
    })
    expect(result.current).toEqual({ width: 420, height: 180, dark: false })

    width = 512
    height = 310
    document.documentElement.classList.add("dark")
    act(() => {
      observerCallback?.([], {} as ResizeObserver)
    })
    expect(result.current).toEqual({ width: 512, height: 310, dark: true })

    height = 360
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(result.current).toEqual({ width: 512, height: 360, dark: true })

    unmount()
    expect(cancelRaf).toHaveBeenCalledWith(42)
    expect(disconnect).toHaveBeenCalledOnce()
    node.remove()
  })
})
