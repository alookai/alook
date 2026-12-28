import { describe, expect, it, vi } from "vitest"
import type { Virtualizer } from "@tanstack/react-virtual"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElement,
  measureCommunityVirtualizerElementFromResizeObserver,
  measureCommunityVirtualizerElementWithStatus,
  observeCommunityVirtualizerRect,
  observeCommunityVirtualizerRectFromResizeObserver,
  scrollCommunityVirtualizerElement,
} from "./virtualizer-react-options"

function makeElement(offsetHeight: number, index = 0): HTMLElement {
  return {
    offsetHeight,
    offsetWidth: 320,
    getAttribute: (name: string) => (name === "data-index" ? String(index) : null),
  } as unknown as HTMLElement
}

function makeInstance(estimate: number, cachedSize?: number): Virtualizer<HTMLDivElement, HTMLElement> {
  const itemSizeCache = new Map<string | number, number>()
  if (cachedSize !== undefined) itemSizeCache.set("k0", cachedSize)
  return {
    options: {
      horizontal: false,
      indexAttribute: "data-index",
      estimateSize: () => estimate,
      getItemKey: () => "k0",
    },
    indexFromElement: () => 0,
    itemSizeCache,
  } as unknown as Virtualizer<HTMLDivElement, HTMLElement>
}

describe("COMMUNITY_VIRTUALIZER_REACT_OPTIONS", () => {
  it("disables flushSync for React 19 compatibility while keeping direct DOM geometry", () => {
    expect(COMMUNITY_VIRTUALIZER_REACT_OPTIONS).toEqual({
      useFlushSync: false,
      directDomUpdates: true,
    })
  })
})

describe("measureCommunityVirtualizerElementWithStatus", () => {
  it("marks offsetHeight === 0 as unmeasured fallback even when itemSizeCache holds a stale entry", () => {
    const el = makeElement(0)
    const instance = makeInstance(120, 120)

    expect(measureCommunityVirtualizerElementWithStatus(el, undefined, instance)).toEqual({
      size: 120,
      measured: false,
    })
    expect(measureCommunityVirtualizerElement(el, undefined, instance)).toBe(120)
  })

  it("returns measured: true when live offsetHeight or borderBoxSize is positive", () => {
    const el = makeElement(184)
    const instance = makeInstance(120)

    expect(measureCommunityVirtualizerElementWithStatus(el, undefined, instance)).toEqual({
      size: 184,
      measured: true,
    })

    const hiddenEl = makeElement(0)
    const entry = {
      borderBoxSize: [{ inlineSize: 320, blockSize: 212.4 }],
    } as unknown as ResizeObserverEntry
    expect(measureCommunityVirtualizerElementWithStatus(hiddenEl, entry, instance)).toEqual({
      size: 212,
      measured: true,
    })
  })

  it("avoids synchronous offsetHeight reads in measureCommunityVirtualizerElementFromResizeObserver when ResizeObserver exists", () => {
    const originalRo = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {} as unknown as typeof ResizeObserver
    try {
      let offsetHeightReads = 0
      const el = {
        get offsetHeight() {
          offsetHeightReads += 1
          return 184
        },
        offsetWidth: 320,
        getAttribute: (name: string) => (name === "data-index" ? "0" : null),
      } as unknown as HTMLElement

      const entry = {
        borderBoxSize: [{ inlineSize: 320, blockSize: 64.4 }],
      } as unknown as ResizeObserverEntry
      expect(measureCommunityVirtualizerElementFromResizeObserver(el, entry, makeInstance(40))).toBe(64)
      expect(measureCommunityVirtualizerElementFromResizeObserver(el, undefined, makeInstance(40, 52))).toBe(52)
      expect(measureCommunityVirtualizerElementFromResizeObserver(el, undefined, makeInstance(40))).toBe(40)
      expect(offsetHeightReads).toBe(0)
    } finally {
      globalThis.ResizeObserver = originalRo
    }
  })
})

describe("observeCommunityVirtualizerRect", () => {
  it("reports raw 0x0 rects to onRawRect while substituting initialRect fallback for TanStack Virtual", () => {
    let observedRect = { width: 0, height: 0 }
    const ro = { cb: null as (() => void) | null }
    class MockResizeObserver {
      constructor(cb: () => void) {
        ro.cb = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const scrollEl = {
      getBoundingClientRect: () => observedRect,
      offsetWidth: 0,
      offsetHeight: 0,
      clientWidth: 0,
      clientHeight: 0,
    }
    const instance = {
      scrollElement: scrollEl,
      targetWindow: {
        ResizeObserver: MockResizeObserver,
        requestAnimationFrame: (fn: FrameRequestCallback) => { fn(0); return 1 },
        cancelAnimationFrame: () => {},
      },
      options: {
        initialRect: { width: 640, height: 800 },
        useAnimationFrameWithResizeObserver: false,
      },
    } as unknown as Virtualizer<HTMLDivElement, HTMLElement>

    const virtualizerCb = vi.fn()
    const rawCb = vi.fn()
    const unsub = observeCommunityVirtualizerRect(instance, virtualizerCb, rawCb)

    expect(rawCb).toHaveBeenLastCalledWith({ width: 0, height: 0 })
    expect(virtualizerCb).toHaveBeenLastCalledWith({ width: 640, height: 800 })

    observedRect = { width: 390, height: 700 }
    scrollEl.offsetWidth = 390
    scrollEl.offsetHeight = 700
    scrollEl.clientWidth = 390
    scrollEl.clientHeight = 700
    ro.cb?.()

    expect(rawCb).toHaveBeenLastCalledWith({ width: 390, height: 700 })
    expect(virtualizerCb).toHaveBeenLastCalledWith({ width: 390, height: 700 })
    unsub?.()
  })

  it("seeds initialRect with zero synchronous clientWidth/clientHeight reads in observeCommunityVirtualizerRectFromResizeObserver", () => {
    const ro = { cb: null as ((entries: ResizeObserverEntry[]) => void) | null }
    class MockRo {
      constructor(cb: (entries: ResizeObserverEntry[]) => void) {
        ro.cb = cb
      }
      observe() {}
      disconnect() {}
    }
    let syncReads = 0
    const scrollEl = {
      get clientWidth() { syncReads += 1; return 280 },
      get clientHeight() { syncReads += 1; return 720 },
      offsetWidth: 280,
      offsetHeight: 720,
      getBoundingClientRect: () => ({ width: 280, height: 720 }),
    }
    const virtualizerCb = vi.fn()
    const rawCb = vi.fn()
    const unsub = observeCommunityVirtualizerRectFromResizeObserver(
      { scrollElement: scrollEl, targetWindow: { ResizeObserver: MockRo }, options: { initialRect: { width: 240, height: 600 } } } as unknown as Virtualizer<HTMLDivElement, HTMLElement>,
      virtualizerCb,
      rawCb,
    )
    expect(syncReads).toBe(0)
    expect(virtualizerCb).toHaveBeenLastCalledWith({ width: 240, height: 600 })
    ro.cb?.([{ contentRect: { width: 0, height: 0 } } as unknown as ResizeObserverEntry])
    expect(rawCb).toHaveBeenLastCalledWith({ width: 0, height: 0 })
    expect(virtualizerCb).toHaveBeenCalledTimes(1)
    ro.cb?.([{ contentRect: { width: 280.4, height: 720.2 } } as unknown as ResizeObserverEntry])
    expect(virtualizerCb).toHaveBeenLastCalledWith({ width: 280, height: 720 })
    expect(syncReads).toBe(0)
    ro.cb?.([])
    expect(syncReads).toBe(2)
    expect(virtualizerCb).toHaveBeenCalledTimes(2)
    unsub?.()
    const fallbackCb = vi.fn()
    observeCommunityVirtualizerRectFromResizeObserver(
      { scrollElement: scrollEl, targetWindow: { requestAnimationFrame: (fn: FrameRequestCallback) => { fn(0); return 1 }, cancelAnimationFrame: () => {} }, options: { initialRect: { width: 240, height: 600 } } } as unknown as Virtualizer<HTMLDivElement, HTMLElement>,
      fallbackCb,
    )?.()
    expect(fallbackCb).toHaveBeenCalledWith({ width: 280, height: 720 })
  })

  it("skips no-op initial scrollTo(0) at top and forwards real scrolls in scrollCommunityVirtualizerElement", () => {
    const scrollTo = vi.fn()
    const mkInstance = (scrollOffset: number | null, scrollTop = 0) => ({
      scrollElement: { scrollTo, scrollTop } as unknown as HTMLDivElement,
      scrollOffset,
      options: { horizontal: false },
    }) as unknown as Virtualizer<HTMLDivElement, HTMLElement>

    scrollCommunityVirtualizerElement(0, {}, mkInstance(null, 0))
    scrollCommunityVirtualizerElement(0, {}, mkInstance(0, 0))
    expect(scrollTo).not.toHaveBeenCalled()

    // Non-zero live DOM scrollTop forces delegation even when cached scrollOffset is still 0.
    scrollCommunityVirtualizerElement(0, {}, mkInstance(0, 180))
    expect(scrollTo).toHaveBeenCalledTimes(1)

    scrollCommunityVirtualizerElement(0, {}, mkInstance(240, 0))
    expect(scrollTo).toHaveBeenCalledTimes(2)

    scrollCommunityVirtualizerElement(120, {}, mkInstance(0, 0))
    expect(scrollTo).toHaveBeenCalledTimes(3)
  })
})
