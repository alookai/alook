import { createElement, useLayoutEffect, useRef } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import {
  animateExpandReveal,
  useComposerHeightMotion,
  useExpandRevealMotion,
  useSkeletonRevealMotion,
  useSurfaceContinuityMotion,
  useTransientRevealScope,
} from "./use-surface-continuity-motion"

function stubMotionEnvironment(reduced: boolean) {
  const cancel = vi.fn()
  const listeners = new Map<string, Set<() => void>>()
  const animate = vi.fn(() => ({
    cancel,
    addEventListener: vi.fn((type: string, cb: () => void) => {
      const set = listeners.get(type) ?? new Set<() => void>()
      set.add(cb)
      listeners.set(type, set)
    }),
    removeEventListener: vi.fn((type: string, cb: () => void) => {
      listeners.get(type)?.delete(cb)
    }),
  }) as unknown as Animation)
  const originalAnimate = HTMLElement.prototype.animate
  const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: reduced && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  } as unknown as MediaQueryList))
  HTMLElement.prototype.animate = animate
  return {
    animate,
    cancel,
    listeners,
    emit: (type: "finish" | "cancel") => {
      for (const cb of [...(listeners.get(type) ?? [])]) cb()
    },
    restore: () => {
      matchMediaSpy.mockRestore()
      HTMLElement.prototype.animate = originalAnimate
    },
  }
}

describe("useSurfaceContinuityMotion", () => {
  it("detaches both finish and cancel listeners when animation completes so zero listeners leak", () => {
    const env = stubMotionEnvironment(false)
    try {
      function Probe({ surfaceKey, orderIndex }: { surfaceKey: string; orderIndex?: number }) {
        const ref = useRef<HTMLDivElement>(null)
        useSurfaceContinuityMotion({ ref, surfaceKey, orderIndex })
        return createElement("div", { ref })
      }
      const view = render(createElement(Probe, { surfaceKey: "a", orderIndex: 1 }))
      view.rerender(createElement(Probe, { surfaceKey: "b", orderIndex: 0 }))
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.listeners.get("finish")?.size).toBe(1)
      expect(env.listeners.get("cancel")?.size).toBe(1)

      env.emit("finish")
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)

      view.unmount()
      expect(env.cancel).not.toHaveBeenCalled()
    } finally {
      env.restore()
    }
  })

  it("uses reduced-motion opacity fallback when prefers-reduced-motion is enabled", () => {
    const env = stubMotionEnvironment(true)
    try {
      function Probe({ surfaceKey }: { surfaceKey: string }) {
        const ref = useRef<HTMLDivElement>(null)
        useSurfaceContinuityMotion({ ref, surfaceKey })
        return createElement("div", { ref })
      }
      const view = render(createElement(Probe, { surfaceKey: "a" }))
      view.rerender(createElement(Probe, { surfaceKey: "b" }))
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[0]).toEqual([{ opacity: 0.9 }, { opacity: 1 }])
      view.unmount()
      expect(env.cancel).toHaveBeenCalledTimes(1)
    } finally {
      env.restore()
    }
  })

  it("animates when a switch passes through a disabled skeleton phase instead of swallowing entrance motion", () => {
    const env = stubMotionEnvironment(false)
    try {
      function Probe({
        surfaceKey,
        orderIndex,
        enabled,
      }: {
        surfaceKey: string
        orderIndex?: number
        enabled: boolean
      }) {
        const ref = useRef<HTMLDivElement>(null)
        useSurfaceContinuityMotion({
          ref,
          surfaceKey,
          orderIndex,
          offsetPx: 12,
          durationMs: 220,
          startOpacity: 0.35,
          enabled,
        })
        return createElement("div", { ref })
      }

      const view = render(createElement(Probe, { surfaceKey: "server:s2", orderIndex: 2, enabled: false }))
      expect(env.animate).not.toHaveBeenCalled()

      view.rerender(createElement(Probe, { surfaceKey: "server:s2", orderIndex: 2, enabled: true }))
      expect(env.animate).not.toHaveBeenCalled()

      view.rerender(createElement(Probe, { surfaceKey: "server:s1", orderIndex: 0, enabled: false }))
      expect(env.animate).not.toHaveBeenCalled()

      view.rerender(createElement(Probe, { surfaceKey: "server:s1", orderIndex: 0, enabled: true }))
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[0]).toEqual([
        { opacity: 0.35, transform: "translate3d(0, -12px, 0)" },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ])

      view.rerender(createElement(Probe, { surfaceKey: "server:s1", orderIndex: 0, enabled: true }))
      expect(env.animate).toHaveBeenCalledTimes(1)

      view.rerender(createElement(Probe, { surfaceKey: "server:s3", orderIndex: 3, enabled: false }))
      expect(env.cancel).toHaveBeenCalledTimes(1)
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)

      view.rerender(createElement(Probe, { surfaceKey: "server:s3", orderIndex: 3, enabled: true }))
      expect(env.animate).toHaveBeenCalledTimes(2)
      expect(env.animate.mock.calls[1]?.[0]).toEqual([
        { opacity: 0.35, transform: "translate3d(0, 12px, 0)" },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ])

      view.unmount()
      expect(env.cancel).toHaveBeenCalledTimes(2)
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)
    } finally {
      env.restore()
    }
  })

  it("suppresses initial animation when ref mounts after an earlier unmounted render and cancels cleanly on rapid switches", () => {
    const env = stubMotionEnvironment(false)
    try {
      function Probe({ surfaceKey, mounted }: { surfaceKey: string; mounted: boolean }) {
        const ref = useRef<HTMLDivElement>(null)
        useSurfaceContinuityMotion({ ref, surfaceKey, offsetPx: 10, startOpacity: 0.4 })
        return mounted ? createElement("div", { ref }) : null
      }

      const view = render(createElement(Probe, { surfaceKey: "/c", mounted: false }))
      expect(env.animate).not.toHaveBeenCalled()

      view.rerender(createElement(Probe, { surfaceKey: "/c/me/friends", mounted: true }))
      expect(env.animate).not.toHaveBeenCalled()

      view.rerender(createElement(Probe, { surfaceKey: "/c/channels/s1/c1", mounted: true }))
      view.rerender(createElement(Probe, { surfaceKey: "/c/channels/s1/c2", mounted: true }))
      expect(env.animate).toHaveBeenCalledTimes(2)
      expect(env.cancel).toHaveBeenCalledTimes(1)
      expect(env.listeners.get("finish")?.size).toBe(1)
      expect(env.listeners.get("cancel")?.size).toBe(1)

      view.unmount()
      expect(env.cancel).toHaveBeenCalledTimes(2)
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)
    } finally {
      env.restore()
    }
  })
})

describe("useExpandRevealMotion", () => {
  it("animates only on false -> true transition, never on initial expanded mount", () => {
    const env = stubMotionEnvironment(false)
    try {
      function Probe({ open }: { open: boolean }) {
        const ref = useRef<HTMLDivElement>(null)
        useExpandRevealMotion({ ref, open })
        return createElement("div", { ref })
      }
      const alreadyOpen = render(createElement(Probe, { open: true }))
      expect(env.animate).not.toHaveBeenCalled()
      alreadyOpen.unmount()

      const view = render(createElement(Probe, { open: false }))
      expect(env.animate).not.toHaveBeenCalled()

      view.rerender(createElement(Probe, { open: true }))
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[0]).toEqual([
        { opacity: 0.25, transform: "translate3d(0, -4px, 0)" },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ])

      view.unmount()
      expect(env.cancel).toHaveBeenCalledTimes(1)
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)
    } finally {
      env.restore()
    }
  })

  it("uses opacity-only fallback when prefers-reduced-motion is enabled and handles null node", () => {
    const env = stubMotionEnvironment(true)
    try {
      expect(animateExpandReveal(null)).toBeNull()
      function Probe({ open }: { open: boolean }) {
        const ref = useRef<HTMLDivElement>(null)
        useExpandRevealMotion({ ref, open })
        return createElement("div", { ref })
      }
      const view = render(createElement(Probe, { open: false }))
      view.rerender(createElement(Probe, { open: true }))
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[0]).toEqual([{ opacity: 0.85 }, { opacity: 1 }])
      env.emit("cancel")
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)
      view.unmount()
    } finally {
      env.restore()
    }
  })

  it("supports custom continuity easing and cancels + detaches listeners immediately when closed mid-flight", () => {
    const env = stubMotionEnvironment(false)
    try {
      function Probe({ open }: { open: boolean }) {
        const ref = useRef<HTMLDivElement>(null)
        useExpandRevealMotion({ ref, open, durationMs: 180, easing: "cubic-bezier(0.32, 0.72, 0, 1)" })
        return open ? createElement("div", { ref }) : null
      }
      const view = render(createElement(Probe, { open: false }))
      view.rerender(createElement(Probe, { open: true }))
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[1]).toEqual({
        duration: 180,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      })
      expect(env.listeners.get("finish")?.size).toBe(1)
      expect(env.listeners.get("cancel")?.size).toBe(1)

      view.rerender(createElement(Probe, { open: false }))
      expect(env.cancel).toHaveBeenCalledTimes(1)
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)
      view.unmount()
    } finally {
      env.restore()
    }
  })
})

describe("useTransientRevealScope", () => {
  it("tracks a triggered scope, clears after windowMs or scroll, and leaks zero scroll listeners", () => {
    vi.useFakeTimers()
    try {
      const scrollEl = document.createElement("div")
      const addSpy = vi.spyOn(scrollEl, "addEventListener")
      const removeSpy = vi.spyOn(scrollEl, "removeEventListener")

      function Probe() {
        const scrollRef = useRef<HTMLElement | null>(scrollEl)
        const { revealingKey, triggerReveal, clearReveal } = useTransientRevealScope({
          scrollElementRef: scrollRef,
          windowMs: 280,
        })
        return createElement(
          "div",
          null,
          createElement("output", { "data-testid": "reveal-key" }, revealingKey ?? ""),
          createElement("button", { type: "button", onClick: () => triggerReveal("proj_a") }, "trigger-a"),
          createElement("button", { type: "button", onClick: () => clearReveal("proj_a") }, "clear-a"),
        )
      }

      const view = render(createElement(Probe))
      expect(view.getByTestId("reveal-key")).toHaveTextContent("")
      expect(addSpy).not.toHaveBeenCalled()

      // Trigger attaches 1 passive scroll listener and auto-clears after 280ms
      fireEvent.click(view.getByText("trigger-a"))
      expect(view.getByTestId("reveal-key")).toHaveTextContent("proj_a")
      expect(addSpy).toHaveBeenCalledTimes(1)
      expect(addSpy).toHaveBeenLastCalledWith("scroll", expect.any(Function), { passive: true })

      act(() => {
        vi.advanceTimersByTime(280)
      })
      expect(view.getByTestId("reveal-key")).toHaveTextContent("")
      expect(removeSpy).toHaveBeenCalledTimes(1)

      // Trigger again -> scroll clears immediately and detaches listener
      fireEvent.click(view.getByText("trigger-a"))
      expect(view.getByTestId("reveal-key")).toHaveTextContent("proj_a")
      expect(addSpy).toHaveBeenCalledTimes(2)

      act(() => {
        scrollEl.dispatchEvent(new Event("scroll"))
      })
      expect(view.getByTestId("reveal-key")).toHaveTextContent("")
      expect(removeSpy).toHaveBeenCalledTimes(2)

      // Trigger again -> unmount cleans up active listener + timer
      fireEvent.click(view.getByText("trigger-a"))
      expect(addSpy).toHaveBeenCalledTimes(3)
      view.unmount()
      expect(removeSpy).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("useSkeletonRevealMotion", () => {
  it("fades in once when transitioning from skeleton to loaded, and skips cached loads", () => {
    const env = stubMotionEnvironment(false)
    try {
      function Probe({ loading }: { loading: boolean }) {
        const ref = useRef<HTMLDivElement>(null)
        useSkeletonRevealMotion({ ref, loading })
        return loading ? createElement("span", null, "skeleton") : createElement("div", { ref }, "loaded")
      }

      const cached = render(createElement(Probe, { loading: false }))
      expect(env.animate).not.toHaveBeenCalled()
      cached.unmount()

      const view = render(createElement(Probe, { loading: true }))
      expect(env.animate).not.toHaveBeenCalled()

      view.rerender(createElement(Probe, { loading: false }))
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[0]).toEqual([{ opacity: 0 }, { opacity: 1 }])

      view.rerender(createElement(Probe, { loading: false }))
      expect(env.animate).toHaveBeenCalledTimes(1)

      view.unmount()
      expect(env.cancel).toHaveBeenCalledTimes(1)
    } finally {
      env.restore()
    }
  })

  it("shortens fade duration under prefers-reduced-motion", () => {
    const env = stubMotionEnvironment(true)
    try {
      function Probe({ loading }: { loading: boolean }) {
        const ref = useRef<HTMLDivElement>(null)
        useSkeletonRevealMotion({ ref, loading })
        return loading ? createElement("span", null, "skeleton") : createElement("div", { ref }, "loaded")
      }
      const view = render(createElement(Probe, { loading: true }))
      view.rerender(createElement(Probe, { loading: false }))
      expect(env.animate).toHaveBeenCalledWith(
        [{ opacity: 0 }, { opacity: 1 }],
        { duration: 100, easing: "ease-out" },
      )
      env.emit("finish")
      view.unmount()
    } finally {
      env.restore()
    }
  })
})

describe("useComposerHeightMotion", () => {
  function stubResizeObserver() {
    const callbacks = new Set<ResizeObserverCallback>()
    const disconnect = vi.fn()
    const observe = vi.fn()
    const OriginalResizeObserver = globalThis.ResizeObserver
    class MockResizeObserver implements ResizeObserver {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        callbacks.add(cb)
      }
      observe(target: Element) {
        observe(target)
      }
      unobserve() {}
      disconnect() {
        callbacks.delete(this.cb)
        disconnect()
      }
    }
    globalThis.ResizeObserver = MockResizeObserver
    return {
      observe,
      disconnect,
      emit: (target: Element, width: number, height: number, useContentRectOnly = false) => {
        const entry = (useContentRectOnly
          ? { target, contentRect: { width, height } }
          : { target, borderBoxSize: [{ inlineSize: width, blockSize: height }], contentRect: { width, height } }
        ) as unknown as ResizeObserverEntry
        for (const cb of [...callbacks]) cb([entry], {} as ResizeObserver)
      },
      restore: () => {
        globalThis.ResizeObserver = OriginalResizeObserver
      },
    }
  }

  function setBoxMetrics(el: HTMLElement, offsetHeight: number, clientHeight: number, offsetWidth?: number) {
    Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => offsetHeight })
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => clientHeight })
    if (offsetWidth !== undefined) {
      Object.defineProperty(el, "offsetWidth", { configurable: true, get: () => offsetWidth })
    }
  }

  function renderProbe(props: { scopeKey?: string; morphKey?: string; enabled?: boolean; onLayoutAfterScope?: (content: HTMLElement) => void } = {}) {
    function Probe({
      scopeKey,
      morphKey = "0:0:0",
      enabled = true,
      onLayoutAfterScope,
    }: {
      scopeKey?: string
      morphKey?: string
      enabled?: boolean
      onLayoutAfterScope?: (content: HTMLElement) => void
    }) {
      const slotRef = useRef<HTMLDivElement>(null)
      const baseRef = useRef<HTMLDivElement>(null)
      const clipRef = useRef<HTMLDivElement>(null)
      const contentRef = useRef<HTMLDivElement>(null)
      useComposerHeightMotion({ slotRef, baseRef, clipRef, contentRef, scopeKey, morphKey, enabled })
      useLayoutEffect(() => {
        if (onLayoutAfterScope && contentRef.current) onLayoutAfterScope(contentRef.current)
      }, [onLayoutAfterScope, scopeKey])
      return createElement(
        "div",
        { ref: slotRef, "data-testid": "slot" },
        createElement(
          "div",
          { ref: baseRef, "data-testid": "base" },
          createElement(
            "div",
            { ref: clipRef, "data-testid": "clip" },
            createElement("div", { ref: contentRef, "data-testid": "content" }),
          ),
        ),
      )
    }
    const view = render(createElement(Probe, props))
    return {
      view,
      rerender: (next: { scopeKey?: string; morphKey?: string; enabled?: boolean; onLayoutAfterScope?: (content: HTMLElement) => void }) =>
        view.rerender(createElement(Probe, next)),
      slot: () => view.getByTestId("slot"),
      base: () => view.getByTestId("base"),
      clip: () => view.getByTestId("clip"),
      content: () => view.getByTestId("content"),
    }
  }

  it("syncs multiline typing resizes in 0ms without WAAPI and cancels any in-flight tray morph", () => {
    const env = stubMotionEnvironment(false)
    const ro = stubResizeObserver()
    try {
      const probe = renderProbe({ scopeKey: "ch-1", morphKey: "0:0:0" })
      const slot = probe.slot()
      const base = probe.base()
      const clip = probe.clip()
      const content = probe.content()
      setBoxMetrics(base, 48, 48)
      setBoxMetrics(content, 48, 48, 600)

      expect(ro.observe).toHaveBeenCalledWith(content)

      // Initial ResizeObserver observation records baseline and sets resting minHeight
      ro.emit(content, 600, 48)
      expect(env.animate).not.toHaveBeenCalled()
      expect(slot.style.minHeight).toBe("48px")

      // Sub-2px noise updates resting minHeight without animating
      ro.emit(content, 600, 49)
      expect(env.animate).not.toHaveBeenCalled()
      expect(slot.style.minHeight).toBe("49px")

      // Multiline typing growth & shrink (morphKey unchanged) snaps in 0ms with zero animations
      setBoxMetrics(base, 144, 144)
      setBoxMetrics(content, 144, 144, 600)
      ro.emit(content, 600, 144)
      expect(env.animate).not.toHaveBeenCalled()
      expect(slot.style.minHeight).toBe("144px")
      expect(slot.getAttribute("data-composer-morphing")).toBeNull()
      expect(clip.style.overflow).toBe("")

      setBoxMetrics(base, 48, 48)
      setBoxMetrics(content, 48, 48, 600)
      ro.emit(content, 600, 48, true)
      expect(env.animate).not.toHaveBeenCalled()
      expect(slot.style.minHeight).toBe("48px")

      // Mid-morph typing resize interrupts active tray animation immediately (0ms)
      setBoxMetrics(base, 84, 84)
      setBoxMetrics(content, 84, 84, 600)
      probe.rerender({ scopeKey: "ch-1", morphKey: "1:0:0" })
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(slot.getAttribute("data-composer-morphing")).toBe("true")

      setBoxMetrics(base, 132, 132)
      setBoxMetrics(content, 132, 132, 600)
      ro.emit(content, 600, 132)
      expect(env.cancel).toHaveBeenCalledTimes(1)
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(slot.style.minHeight).toBe("132px")
      expect(slot.getAttribute("data-composer-morphing")).toBeNull()
      expect(clip.style.overflow).toBe("")

      probe.view.unmount()
      expect(ro.disconnect).toHaveBeenCalledTimes(1)
    } finally {
      ro.restore()
      env.restore()
    }
  })

  it("morphs structural morphKey grow (135ms) and shrink (115ms) pre-paint with strict inner clipRef containment and zero listener leaks", () => {
    const env = stubMotionEnvironment(false)
    const ro = stubResizeObserver()
    try {
      const probe = renderProbe({ scopeKey: "ch-1", morphKey: "0:0:0" })
      const slot = probe.slot()
      const base = probe.base()
      const clip = probe.clip()
      const content = probe.content()
      setBoxMetrics(base, 48, 48)
      setBoxMetrics(content, 48, 48, 600)
      ro.emit(content, 600, 48)

      // Structural tray grow (e.g. reply bar opened): 48 -> 124
      setBoxMetrics(base, 124, 124)
      setBoxMetrics(content, 124, 124, 600)
      probe.rerender({ scopeKey: "ch-1", morphKey: "1:0:0" })
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]).toEqual([
        [{ height: "48px" }, { height: "124px" }],
        { duration: 135, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      ])
      expect(slot.style.height).toBe("124px")
      expect(slot.style.contain).toBe("layout")
      expect(slot.getAttribute("data-composer-morphing")).toBe("true")
      expect(base.style.display).toBe("flex")
      expect(base.style.justifyContent).toBe("flex-end")
      expect(base.style.overflow).toBe("")
      expect(base.style.position).toBe("")
      expect(base.style.willChange).toBe("")
      expect(clip.style.overflow).toBe("hidden")
      expect(clip.style.display).toBe("flex")
      expect(clip.style.justifyContent).toBe("flex-end")
      expect(clip.style.flex).toBe("1 1 0%")
      expect(clip.style.height).toBe("100%")
      expect(clip.style.maxHeight).toBe("100%")
      expect(clip.style.minHeight).toBe("0px")
      expect(clip.style.borderRadius).toBe("inherit")
      expect(env.listeners.get("finish")?.size).toBe(1)
      expect(env.listeners.get("cancel")?.size).toBe(1)

      // Same-frame ResizeObserver reporting the new 124px tray height does not cancel the active morph
      ro.emit(content, 600, 124)
      expect(env.cancel).not.toHaveBeenCalled()
      expect(slot.getAttribute("data-composer-morphing")).toBe("true")

      env.emit("finish")
      expect(slot.style.height).toBe("")
      expect(slot.style.minHeight).toBe("124px")
      expect(slot.style.contain).toBe("")
      expect(slot.getAttribute("data-composer-morphing")).toBeNull()
      expect(base.style.overflow).toBe("")
      expect(base.style.display).toBe("")
      expect(clip.style.overflow).toBe("")
      expect(clip.style.display).toBe("")
      expect(clip.style.flex).toBe("")
      expect(clip.style.height).toBe("")
      expect(clip.style.maxHeight).toBe("")
      expect(clip.style.minHeight).toBe("")
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)

      // Structural tray shrink: 124 -> 48 holds slot at max(from, to) = 124px with 115ms duration
      setBoxMetrics(base, 48, 48)
      setBoxMetrics(content, 48, 48, 600)
      probe.rerender({ scopeKey: "ch-1", morphKey: "0:0:0" })
      expect(env.animate).toHaveBeenCalledTimes(2)
      expect(env.animate.mock.calls[1]).toEqual([
        [{ height: "124px" }, { height: "48px" }],
        { duration: 115, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      ])
      expect(slot.style.height).toBe("124px")
      expect(slot.style.contain).toBe("layout")
      expect(slot.getAttribute("data-composer-morphing")).toBe("true")
      expect(base.style.position).toBe("")
      expect(base.style.overflow).toBe("")
      expect(base.style.display).toBe("flex")
      expect(clip.style.overflow).toBe("hidden")

      env.emit("finish")
      expect(slot.style.height).toBe("")
      expect(slot.style.minHeight).toBe("48px")
      expect(slot.style.contain).toBe("")
      expect(slot.getAttribute("data-composer-morphing")).toBeNull()
      expect(base.style.position).toBe("")
      expect(base.style.display).toBe("")
      expect(clip.style.overflow).toBe("")
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)

      probe.view.unmount()
      expect(ro.disconnect).toHaveBeenCalledTimes(1)
    } finally {
      ro.restore()
      env.restore()
    }
  })

  it("retargets smoothly from active offsetHeight, accounts for themed borders, and handles width-change/zero-size edges", () => {
    const env = stubMotionEnvironment(false)
    const ro = stubResizeObserver()
    try {
      const probe = renderProbe({ scopeKey: "shipmas-ch", morphKey: "0:0:0" })
      const base = probe.base()
      const clip = probe.clip()
      const content = probe.content()

      // Shipmas 2px top + 2px bottom border => borderY = 4px
      setBoxMetrics(base, 52, 48)
      setBoxMetrics(content, 48, 48, 600)
      ro.emit(content, 600, 48)

      setBoxMetrics(base, 128, 124)
      setBoxMetrics(content, 124, 124, 600)
      probe.rerender({ scopeKey: "shipmas-ch", morphKey: "0:1:0" })
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[0]).toEqual([{ height: "52px" }, { height: "128px" }])
      expect(base.style.overflow).toBe("")
      expect(clip.style.overflow).toBe("hidden")

      // Mid-animation retarget when visual height is currently 90px (borderY = 4px)
      setBoxMetrics(base, 90, 86)
      setBoxMetrics(content, 48, 48, 600)
      probe.rerender({ scopeKey: "shipmas-ch", morphKey: "0:0:0" })
      expect(env.cancel).toHaveBeenCalledTimes(1)
      expect(env.animate).toHaveBeenCalledTimes(2)
      expect(env.animate.mock.calls[1]).toEqual([
        [{ height: "90px" }, { height: "52px" }],
        { duration: 115, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      ])

      // Retarget when current visual height already equals target height (< 2px delta) cancels without re-animating
      setBoxMetrics(base, 90, 86)
      setBoxMetrics(content, 86, 86, 600)
      probe.rerender({ scopeKey: "shipmas-ch", morphKey: "1:0:0" })
      expect(env.cancel).toHaveBeenCalledTimes(2)
      expect(env.animate).toHaveBeenCalledTimes(2)

      // Width resize via ResizeObserver cancels active animation without animating
      setBoxMetrics(base, 128, 124)
      setBoxMetrics(content, 124, 124, 600)
      probe.rerender({ scopeKey: "shipmas-ch", morphKey: "1:1:0" })
      expect(env.animate).toHaveBeenCalledTimes(3)
      ro.emit(content, 480, 140)
      expect(env.cancel).toHaveBeenCalledTimes(3)
      expect(env.animate).toHaveBeenCalledTimes(3)
      expect(clip.style.overflow).toBe("")
      expect(probe.slot().style.contain).toBe("")

      // Width change coinciding with morphKey change snaps without animating
      setBoxMetrics(base, 92, 88)
      setBoxMetrics(content, 88, 88, 360)
      probe.rerender({ scopeKey: "shipmas-ch", morphKey: "0:0:0" })
      expect(env.animate).toHaveBeenCalledTimes(3)
      expect(probe.slot().style.minHeight).toBe("92px")

      // Zero-size content on morphKey change clears baseline without animating
      setBoxMetrics(content, 0, 0, 0)
      probe.rerender({ scopeKey: "shipmas-ch", morphKey: "1:0:0" })
      expect(env.animate).toHaveBeenCalledTimes(3)
      expect(probe.slot().style.minHeight).toBe("")

      probe.view.unmount()
    } finally {
      ro.restore()
      env.restore()
    }
  })

  it("resets synchronously in layout phase on scopeKey switch and clears active morph when hidden (0x0)", () => {
    const env = stubMotionEnvironment(false)
    const ro = stubResizeObserver()
    try {
      const probe = renderProbe({ scopeKey: "ch-a", morphKey: "0:0:0" })
      const slot = probe.slot()
      const base = probe.base()
      const clip = probe.clip()
      const content = probe.content()
      setBoxMetrics(base, 48, 48)
      setBoxMetrics(content, 48, 48, 600)
      ro.emit(content, 600, 48)
      setBoxMetrics(base, 124, 124)
      setBoxMetrics(content, 124, 124, 600)
      probe.rerender({ scopeKey: "ch-a", morphKey: "1:0:0" })
      expect(env.animate).toHaveBeenCalledTimes(1)

      // Channel switch (even with simultaneous morphKey change) resets synchronously without animating
      // and performs zero synchronous layout reads (offsetWidth/offsetHeight) during commit/layout phase.
      let syncLayoutReads = 0
      Object.defineProperty(content, "offsetWidth", { configurable: true, get: () => { syncLayoutReads += 1; return 600 } })
      Object.defineProperty(content, "offsetHeight", { configurable: true, get: () => { syncLayoutReads += 1; return 48 } })
      setBoxMetrics(base, 48, 48)
      probe.rerender({
        scopeKey: "ch-b",
        morphKey: "0:0:0",
      })
      expect(syncLayoutReads).toBe(0)
      ro.emit(content, 600, 48)
      setBoxMetrics(content, 48, 48, 600)
      expect(env.cancel).toHaveBeenCalledTimes(1)
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(slot.style.height).toBe("")
      expect(slot.style.minHeight).toBe("48px")
      expect(slot.style.contain).toBe("")
      expect(clip.style.overflow).toBe("")

      // Start a new morph in ch-b, then hide pane (0x0): stops active animation and resets baseline
      setBoxMetrics(base, 124, 124)
      setBoxMetrics(content, 124, 124, 600)
      probe.rerender({ scopeKey: "ch-b", morphKey: "1:0:0" })
      expect(env.animate).toHaveBeenCalledTimes(2)
      expect(slot.style.contain).toBe("layout")

      ro.emit(content, 0, 0)
      expect(env.cancel).toHaveBeenCalledTimes(2)
      expect(slot.style.height).toBe("")
      expect(slot.style.minHeight).toBe("")
      expect(slot.style.contain).toBe("")
      expect(clip.style.overflow).toBe("")

      // Unhiding pane to 48px records fresh baseline without triggering a 0 -> 48px morph
      setBoxMetrics(base, 48, 48)
      setBoxMetrics(content, 48, 48, 600)
      ro.emit(content, 600, 48)
      expect(env.animate).toHaveBeenCalledTimes(2)

      // Zero-width collapse also resets baseline cleanly without animating on restore
      ro.emit(content, 0, 48)
      ro.emit(content, 600, 124)
      expect(env.animate).toHaveBeenCalledTimes(2)

      probe.view.unmount()
    } finally {
      ro.restore()
      env.restore()
    }
  })

  it("skips animation under prefers-reduced-motion, disabled, or missing WAAPI", () => {
    const reducedEnv = stubMotionEnvironment(true)
    const ro = stubResizeObserver()
    try {
      const probe = renderProbe({ scopeKey: "ch-a", morphKey: "0:0:0" })
      const base = probe.base()
      const content = probe.content()
      setBoxMetrics(base, 48, 48)
      setBoxMetrics(content, 48, 48, 600)
      ro.emit(content, 600, 48)
      setBoxMetrics(base, 120, 120)
      setBoxMetrics(content, 120, 120, 600)
      probe.rerender({ scopeKey: "ch-a", morphKey: "1:0:0" })
      expect(reducedEnv.animate).not.toHaveBeenCalled()
      probe.view.unmount()
    } finally {
      ro.restore()
      reducedEnv.restore()
    }

    const env = stubMotionEnvironment(false)
    const ro2 = stubResizeObserver()
    try {
      const probe = renderProbe({ scopeKey: "ch-a", morphKey: "0:0:0", enabled: true })
      const base = probe.base()
      const content = probe.content()
      setBoxMetrics(base, 48, 48)
      setBoxMetrics(content, 48, 48, 600)
      ro2.emit(content, 600, 48)
      probe.rerender({ scopeKey: "ch-a", morphKey: "1:0:0", enabled: false })
      setBoxMetrics(base, 124, 124)
      setBoxMetrics(content, 124, 124, 600)
      probe.rerender({ scopeKey: "ch-a", morphKey: "1:1:0", enabled: false })
      expect(env.animate).not.toHaveBeenCalled()
      probe.view.unmount()
    } finally {
      ro2.restore()
      env.restore()
    }

    const originalAnimate = HTMLElement.prototype.animate
    const ro3 = stubResizeObserver()
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: undefined })
    try {
      const probe = renderProbe({ scopeKey: "no-waapi", morphKey: "0:0:0" })
      const base = probe.base()
      const clip = probe.clip()
      const content = probe.content()
      setBoxMetrics(base, 48, 48)
      setBoxMetrics(content, 48, 48, 600)
      ro3.emit(content, 600, 48)
      setBoxMetrics(base, 120, 120)
      setBoxMetrics(content, 120, 120, 600)
      probe.rerender({ scopeKey: "no-waapi", morphKey: "1:0:0" })
      expect(clip.style.overflow).toBe("")
      probe.view.unmount()
    } finally {
      ro3.restore()
      Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: originalAnimate })
    }
  })
})
