import { createElement, useRef } from "react"
import { describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import {
  useExpandRevealMotion,
  useSkeletonRevealMotion,
  useSplitPanelRevealMotion,
} from "./use-surface-continuity-motion"

function stubMotionEnvironment(reduced: boolean) {
  const cancel = vi.fn()
  const animate = vi.fn(() => ({ cancel, addEventListener: vi.fn() }) as unknown as Animation)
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
    restore: () => {
      matchMediaSpy.mockRestore()
      HTMLElement.prototype.animate = originalAnimate
    },
  }
}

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
    } finally {
      env.restore()
    }
  })

  it("uses opacity-only fallback when prefers-reduced-motion is enabled", () => {
    const env = stubMotionEnvironment(true)
    try {
      function Probe({ open }: { open: boolean }) {
        const ref = useRef<HTMLDivElement>(null)
        useExpandRevealMotion({ ref, open })
        return createElement("div", { ref })
      }
      const view = render(createElement(Probe, { open: false }))
      view.rerender(createElement(Probe, { open: true }))
      expect(env.animate).toHaveBeenCalledTimes(1)
      expect(env.animate.mock.calls[0]?.[0]).toEqual([{ opacity: 0.85 }, { opacity: 1 }])
      view.unmount()
    } finally {
      env.restore()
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
})

describe("useSplitPanelRevealMotion", () => {
  it("suppresses reveal across scopeKey changes", () => {
    const env = stubMotionEnvironment(false)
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
      view.unmount()
    } finally {
      env.restore()
    }
  })
})
