import { createElement, useRef } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import {
  animateExpandReveal,
  useComposerTrayExit,
  useExpandRevealMotion,
  useSkeletonRevealMotion,
  useSplitPanelRevealMotion,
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

describe("useSplitPanelRevealMotion", () => {
  it("suppresses reveal across scopeKey changes and supports reduced-motion fallback", () => {
    const env = stubMotionEnvironment(true)
    try {
      function Probe({ open, scopeKey }: { open: boolean; scopeKey: string }) {
        const ref = useRef<HTMLDivElement>(null)
        useSplitPanelRevealMotion({ ref, open, settled: true, scopeKey })
        return createElement("div", { ref })
      }
      const view = render(createElement(Probe, { open: false, scopeKey: "ch-a" }))
      view.rerender(createElement(Probe, { open: true, scopeKey: "ch-b" }))
      expect(env.animate).not.toHaveBeenCalled()

      view.rerender(createElement(Probe, { open: false, scopeKey: "ch-b" }))
      view.rerender(createElement(Probe, { open: true, scopeKey: "ch-b" }))
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[0]).toEqual([{ opacity: 0.9 }, { opacity: 1 }])
      env.emit("finish")
      view.unmount()
    } finally {
      env.restore()
    }
  })
})

describe("useComposerTrayExit", () => {
  it("runs pure-GPU WAAPI exit on open -> close, detaches both listeners on finish, and handles inline snapshot objects without looping", () => {
    const env = stubMotionEnvironment(false)
    try {
      function Probe({ active, label }: { active: boolean; label: string }) {
        const { exiting, exitingRef } = useComposerTrayExit({
          active,
          snapshotKey: active ? label : "",
          snapshot: active ? { label } : null,
        })
        return exiting
          ? createElement("div", { ref: exitingRef, "data-testid": "tray-exit" }, exiting.label)
          : null
      }

      const view = render(createElement(Probe, { active: true, label: "first" }))
      expect(view.queryByTestId("tray-exit")).toBeNull()
      expect(env.animate).not.toHaveBeenCalled()

      // Inline snapshot updates with same or updated key while active must not trigger exit animation or loop
      view.rerender(createElement(Probe, { active: true, label: "first" }))
      view.rerender(createElement(Probe, { active: true, label: "updated" }))
      expect(view.queryByTestId("tray-exit")).toBeNull()
      expect(env.animate).not.toHaveBeenCalled()

      // Closing triggers GPU-only transform + opacity WAAPI exit
      view.rerender(createElement(Probe, { active: false, label: "" }))
      expect(view.getByTestId("tray-exit")).toHaveTextContent("updated")
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[0]).toEqual([
        { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
        { opacity: 0, transform: "translate3d(0, 10px, 0) scale(0.985)" },
      ])
      expect(env.listeners.get("finish")?.size).toBe(2)
      expect(env.listeners.get("cancel")?.size).toBe(2)

      act(() => {
        env.emit("finish")
      })
      expect(view.queryByTestId("tray-exit")).toBeNull()
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)
      view.unmount()
    } finally {
      env.restore()
    }
  })

  it("uses opacity-only fallback under prefers-reduced-motion and cancels immediately on rapid reopen or unmount", () => {
    const env = stubMotionEnvironment(true)
    try {
      function Probe({ active }: { active: boolean }) {
        const { exiting, exitingRef } = useComposerTrayExit({
          active,
          snapshotKey: active ? "snap" : "",
          snapshot: active ? "snap" : null,
        })
        return exiting
          ? createElement("div", { ref: exitingRef, "data-testid": "tray-exit" }, exiting)
          : null
      }

      const view = render(createElement(Probe, { active: true }))
      view.rerender(createElement(Probe, { active: false }))
      expect(view.getByTestId("tray-exit")).toBeInTheDocument()
      expect(env.animate).toHaveBeenCalledWith(
        [{ opacity: 1 }, { opacity: 0 }],
        { duration: 110, easing: "ease-out", fill: "forwards" },
      )

      // Rapid reopen cancels in-flight exit immediately
      view.rerender(createElement(Probe, { active: true }))
      expect(view.queryByTestId("tray-exit")).toBeNull()
      expect(env.cancel).toHaveBeenCalledTimes(1)
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)

      // Unmount while exiting cancels cleanly
      view.rerender(createElement(Probe, { active: false }))
      expect(view.getByTestId("tray-exit")).toBeInTheDocument()
      view.unmount()
      expect(env.cancel).toHaveBeenCalledTimes(2)
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)
    } finally {
      env.restore()
    }
  })

  it("skips exit ghost when Element.prototype.animate is unavailable", () => {
    const originalAnimate = Element.prototype.animate
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: undefined })
    try {
      function Probe({ active }: { active: boolean }) {
        const { exiting, exitingRef } = useComposerTrayExit({
          active,
          snapshotKey: active ? "snap" : "",
          snapshot: active ? "snap" : null,
        })
        return exiting
          ? createElement("div", { ref: exitingRef, "data-testid": "tray-exit" }, exiting)
          : null
      }
      const view = render(createElement(Probe, { active: true }))
      view.rerender(createElement(Probe, { active: false }))
      expect(view.queryByTestId("tray-exit")).toBeNull()
      view.unmount()
    } finally {
      Object.defineProperty(Element.prototype, "animate", { configurable: true, value: originalAnimate })
    }
  })

  it("suppresses exit ghost and cancels mid-flight animation when scopeKey changes", () => {
    const env = stubMotionEnvironment(false)
    try {
      function Probe({ active, scopeKey, label }: { active: boolean; scopeKey: string; label: string }) {
        const { exiting, exitingRef } = useComposerTrayExit({
          scopeKey,
          active,
          snapshotKey: active ? label : "",
          snapshot: active ? label : null,
        })
        return exiting
          ? createElement("div", { ref: exitingRef, "data-testid": "tray-exit" }, exiting)
          : null
      }

      // Closing while switching scopeKey must not flash a ghost from the previous scope
      const view = render(createElement(Probe, { active: true, scopeKey: "ch-a", label: "channel-a-reply" }))
      view.rerender(createElement(Probe, { active: false, scopeKey: "ch-b", label: "" }))
      expect(view.queryByTestId("tray-exit")).toBeNull()
      expect(env.animate).not.toHaveBeenCalled()

      // Switching scopeKey mid-exit must cancel the running animation and detach all listeners
      view.rerender(createElement(Probe, { active: true, scopeKey: "ch-b", label: "channel-b-reply" }))
      view.rerender(createElement(Probe, { active: false, scopeKey: "ch-b", label: "" }))
      expect(view.getByTestId("tray-exit")).toHaveTextContent("channel-b-reply")
      expect(env.animate).toHaveBeenCalledTimes(1)

      view.rerender(createElement(Probe, { active: false, scopeKey: "ch-c", label: "" }))
      expect(view.queryByTestId("tray-exit")).toBeNull()
      expect(env.cancel).toHaveBeenCalledTimes(1)
      expect(env.listeners.get("finish")?.size).toBe(0)
      expect(env.listeners.get("cancel")?.size).toBe(0)
      view.unmount()
    } finally {
      env.restore()
    }
  })
})
