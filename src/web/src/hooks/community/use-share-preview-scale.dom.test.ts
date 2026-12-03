import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { useSharePreviewScale } from "./use-share-preview-scale"

describe("useSharePreviewScale", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("scales proportionally when stage is narrower than card width, tracks ResizeObserver, and cleans up", () => {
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

    const stage = document.createElement("div")
    const card = document.createElement("div")
    let stageWidth = 700
    let cardHeight = 260
    Object.defineProperty(stage, "clientWidth", { get: () => stageWidth, configurable: true })
    Object.defineProperty(card, "offsetHeight", { get: () => cardHeight, configurable: true })
    Object.defineProperty(card, "scrollHeight", { get: () => cardHeight, configurable: true })

    const { result, rerender, unmount } = renderHook(
      ({ cardWidth }: { cardWidth: number }) => useSharePreviewScale(stage, card, cardWidth),
      { initialProps: { cardWidth: 560 } },
    )

    expect(observe).toHaveBeenCalledWith(stage)
    expect(observe).toHaveBeenCalledWith(card)
    expect(result.current).toEqual({ scale: 1, scaledWidth: 560, scaledHeight: 260 })

    stageWidth = 350
    act(() => {
      observerCallback?.([], {} as ResizeObserver)
    })
    expect(result.current.scale).toBeCloseTo(350 / 560, 6)
    expect(result.current.scaledWidth).toBe(350)
    expect(result.current.scaledHeight).toBe(Math.ceil(260 * (350 / 560)))

    cardHeight = 400
    rerender({ cardWidth: 680 })
    expect(result.current.scale).toBeCloseTo(350 / 680, 6)
    expect(result.current.scaledWidth).toBe(350)
    expect(result.current.scaledHeight).toBe(Math.ceil(400 * (350 / 680)))

    unmount()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it("returns stable unscaled fallback when stage node is null", () => {
    const { result, rerender } = renderHook(
      ({ cardWidth }: { cardWidth: number }) => useSharePreviewScale(null, null, cardWidth),
      { initialProps: { cardWidth: 560 } },
    )
    const first = result.current
    expect(first).toEqual({ scale: 1, scaledWidth: 560, scaledHeight: null })
    rerender({ cardWidth: 560 })
    expect(result.current).toBe(first)
  })
})
