import * as React from "react"
import globalsCss from "../../app/globals.css?raw"
import rootLayoutSource from "../../app/layout.tsx?raw"
import { CSPProvider } from "@base-ui/react/csp-provider"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "./scroll-area"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function flushFrame() {
  await act(async () => {
    if (typeof requestAnimationFrame === "function") {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(undefined))))
    }
    await new Promise((r) => setTimeout(r, 0))
  })
}

async function flushIdleResize() {
  await act(async () => { await new Promise((r) => setTimeout(r, 110)) })
  await flushFrame()
}

type TrackedResizeObserver = { callback: ResizeObserverCallback; targets: Element[] }

function installResizeObserverTracker() {
  const observers: TrackedResizeObserver[] = []
  vi.stubGlobal("ResizeObserver", class {
    private readonly entry: TrackedResizeObserver
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: [] }
      observers.push(this.entry)
    }
    observe(target: Element) { this.entry.targets.push(target) }
    disconnect() {}
    unobserve() {}
  })
  return {
    observers,
    forTarget: (target: Element) => observers.find((entry) => entry.targets.includes(target)),
  }
}

function defineViewportSize(
  viewport: HTMLElement,
  dims: {
    clientHeight?: number | (() => number)
    scrollHeight?: number | (() => number)
    clientWidth?: number
    scrollWidth?: number
  },
) {
  const ch = dims.clientHeight ?? 200
  const sh = dims.scrollHeight ?? 1000
  Object.defineProperty(viewport, "clientHeight", typeof ch === "function" ? { configurable: true, get: ch } : { configurable: true, value: ch })
  Object.defineProperty(viewport, "scrollHeight", typeof sh === "function" ? { configurable: true, get: sh } : { configurable: true, value: sh })
  Object.defineProperty(viewport, "clientWidth", { configurable: true, value: dims.clientWidth ?? 200 })
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: dims.scrollWidth ?? 200 })
}

function setupThumbDrag(scrollbar: HTMLElement, thumb: HTMLElement, hasPointerCapture = true, thumbHeight = 40) {
  Object.defineProperty(scrollbar, "offsetHeight", { configurable: true, value: 200 })
  Object.defineProperty(thumb, "offsetHeight", { configurable: true, value: thumbHeight })
  thumb.setPointerCapture = vi.fn()
  thumb.releasePointerCapture = vi.fn()
  thumb.hasPointerCapture = vi.fn(() => hasPointerCapture)
}

describe("ScrollArea", () => {
  it("renders a zero-gutter Base UI scroll viewport and ScrollAreaContent without fit-content minWidth", () => {
    const view = render(
      <ScrollArea className="h-40 w-40" viewportProps={{ "data-testid": "viewport" }}>
        <div className="h-96">Tall content</div>
      </ScrollArea>,
    )

    const root = view.container.querySelector('[data-slot="scroll-area"]')
    const viewport = view.getByTestId("viewport")
    const content = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-content"]')
    expect(root).not.toBeNull()
    expect(viewport).toHaveAttribute("data-slot", "scroll-area-viewport")
    expect(viewport).toHaveClass("scrollbar-none", "overflow-x-clip", "overflow-y-auto")
    expect(viewport.style.overflow).toBe("")
    expect(content).not.toBeNull()
    expect(content).toHaveClass("min-w-0")
    expect(content!.style.minWidth).toBe("")
  })

  it("renders an overlay scrollbar with hover/scroll reveal and semantic thumb tokens when mounted", () => {
    const view = render(
      <ScrollAreaRoot className="h-40 w-40">
        <ScrollAreaViewport data-testid="custom-viewport">
          <ScrollAreaContent>
            <div className="h-96">Tall content</div>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar keepMounted orientation="vertical" />
      </ScrollAreaRoot>,
    )

    const scrollbar = view.container.querySelector('[data-slot="scroll-area-scrollbar"]')
    const thumb = view.container.querySelector('[data-slot="scroll-area-thumb"]')
    expect(scrollbar).not.toBeNull()
    expect(scrollbar).toHaveAttribute("aria-hidden", "true")
    expect(scrollbar).toHaveClass(
      "z-20",
      "opacity-0",
      "pointer-events-none",
      "data-hovering:opacity-100",
      "data-hovering:pointer-events-auto",
      "data-scrolling:opacity-100",
      "data-scrolling:pointer-events-auto",
      "motion-reduce:transition-none",
    )
    expect(thumb).not.toBeNull()
    expect(thumb).toHaveClass(
      "bg-foreground/20",
      "hover:bg-foreground/35",
      "active:bg-foreground/45",
    )
  })

  it("mounts the vertical overlay scrollbar when async content grows past viewport height", async () => {
    const tracker = installResizeObserverTracker()

    let scrollHeight = 120
    const view = render(
      <ScrollAreaRoot className="h-50 w-40">
        <ScrollAreaViewport data-testid="async-viewport">
          <ScrollAreaContent data-testid="async-content">
            <div>Initial short list</div>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>,
    )

    const root = view.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!
    const viewport = view.getByTestId("async-viewport")
    const content = view.getByTestId("async-content")
    defineViewportSize(viewport, { scrollHeight: () => scrollHeight })

    const contentObserver = tracker.forTarget(content)
    expect(contentObserver).toBeDefined()

    await act(async () => {
      await Promise.resolve()
      contentObserver!.callback([], {} as ResizeObserver)
    })
    await flushFrame()
    expect(view.container.querySelector('[data-slot="scroll-area-scrollbar"]')).toBeNull()
    expect(root).not.toHaveAttribute("data-overflow-y-end")

    scrollHeight = 1200
    await act(async () => {
      contentObserver!.callback([], {} as ResizeObserver)
    })
    await flushIdleResize()
    expect(view.container.querySelector('[data-slot="scroll-area-scrollbar"]')).not.toBeNull()
    expect(root).toHaveAttribute("data-overflow-y-end")
  })

  it("skips unused overflow CSS variable writes and subtree getAnimations scans while keeping thumb positioning and overflow edges", async () => {
    const setPropertySpy = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty")
    const originalGetAnimations = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "getAnimations")
    const getAnimationsSpy = vi.fn(() => [])
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      writable: true,
      value: getAnimationsSpy,
    })

    try {
      const view = render(
        <ScrollArea className="h-50 w-40" viewportProps={{ "data-testid": "perf-viewport" }}>
          <div className="h-240">Tall content</div>
        </ScrollArea>,
      )

      const root = view.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!
      const viewport = view.getByTestId("perf-viewport")
      defineViewportSize(viewport, { scrollHeight: 1200 })

      await act(async () => {
        await Promise.resolve()
        await new Promise((resolve) => setTimeout(resolve, 10))
      })

      const scrollbar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')
      const thumb = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')
      expect(scrollbar).not.toBeNull()
      expect(thumb).not.toBeNull()

      Object.defineProperty(scrollbar!, "offsetHeight", { configurable: true, value: 200 })
      Object.defineProperty(thumb!, "offsetHeight", { configurable: true, value: 33 })

      await act(async () => {
        viewport.scrollTop = 0
        fireEvent.scroll(viewport)
        await Promise.resolve()
      })
      expect(thumb!.style.transform).toBe("translate3d(0,0px,0)")
      expect(viewport).not.toHaveAttribute("data-overflow-y-start")
      expect(viewport).toHaveAttribute("data-overflow-y-end")
      expect(root).not.toHaveAttribute("data-overflow-y-start")
      expect(root).toHaveAttribute("data-overflow-y-end")

      await act(async () => {
        viewport.scrollTop = 500
        fireEvent.scroll(viewport)
        await Promise.resolve()
      })
      expect(thumb!.style.transform).not.toBe("translate3d(0,0px,0)")
      expect(viewport).toHaveAttribute("data-overflow-y-start")
      expect(viewport).toHaveAttribute("data-overflow-y-end")
      expect(root).toHaveAttribute("data-overflow-y-start")
      expect(root).toHaveAttribute("data-overflow-y-end")

      await act(async () => {
        viewport.scrollTop = 1000
        fireEvent.scroll(viewport)
        await Promise.resolve()
      })
      expect(viewport).toHaveAttribute("data-overflow-y-start")
      expect(viewport).not.toHaveAttribute("data-overflow-y-end")
      expect(root).toHaveAttribute("data-overflow-y-start")
      expect(root).not.toHaveAttribute("data-overflow-y-end")

      const overflowVarWrites = setPropertySpy.mock.calls.filter(([prop]) =>
        typeof prop === "string" && prop.startsWith("--scroll-area-overflow-"),
      )
      expect(overflowVarWrites).toEqual([])
      expect(viewport.style.getPropertyValue("--scroll-area-overflow-x-start")).toBe("")
      expect(viewport.style.getPropertyValue("--scroll-area-overflow-x-end")).toBe("")
      expect(viewport.style.getPropertyValue("--scroll-area-overflow-y-start")).toBe("")
      expect(viewport.style.getPropertyValue("--scroll-area-overflow-y-end")).toBe("")
      expect(getAnimationsSpy).not.toHaveBeenCalled()
    } finally {
      if (originalGetAnimations) {
        Object.defineProperty(HTMLElement.prototype, "getAnimations", originalGetAnimations)
      } else {
        delete (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations
      }
    }
  })

  it("supports hover reveal and pointer thumb dragging", async () => {
    const view = render(
      <ScrollArea className="h-50 w-40" viewportProps={{ "data-testid": "drag-viewport" }}>
        <div className="h-240">Draggable content</div>
      </ScrollArea>,
    )

    const root = view.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!
    const viewport = view.getByTestId("drag-viewport")
    defineViewportSize(viewport, {})

    await act(async () => {
      await Promise.resolve()
    })

    const scrollbar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')!
    const thumb = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
    setupThumbDrag(scrollbar, thumb, true)

    await act(async () => {
      fireEvent.pointerEnter(root, { pointerType: "mouse" })
    })
    expect(scrollbar).toHaveAttribute("data-hovering")

    await act(async () => {
      fireEvent.pointerDown(thumb, { button: 0, pointerId: 1, clientY: 10 })
      fireEvent.pointerMove(thumb, { pointerId: 1, buttons: 1, clientY: 90 })
    })
    expect(viewport.scrollTop).toBe(400)
    expect(scrollbar).toHaveAttribute("data-scrolling")

    await act(async () => {
      fireEvent.pointerUp(thumb, { pointerId: 1 })
    })
    expect(scrollbar).not.toHaveAttribute("data-scrolling")
  })

  it("clears thumb drag on direct lostpointercapture while ignoring bubbled child events", async () => {
    const view = render(
      <ScrollArea className="h-50 w-40" viewportProps={{ "data-testid": "lost-capture-viewport" }}>
        <div className="h-240">Draggable content</div>
      </ScrollArea>,
    )

    const viewport = view.getByTestId("lost-capture-viewport")
    defineViewportSize(viewport, {})

    await act(async () => {
      await Promise.resolve()
    })

    const scrollbar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')!
    const thumb = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
    const child = document.createElement("span")
    thumb.appendChild(child)
    setupThumbDrag(scrollbar, thumb, false)

    await act(async () => {
      fireEvent.pointerDown(thumb, { button: 0, pointerId: 7, clientY: 10 })
      fireEvent.pointerMove(thumb, { pointerId: 7, buttons: 1, clientY: 50 })
    })
    expect(viewport.scrollTop).toBe(200)
    expect(scrollbar).toHaveAttribute("data-scrolling")

    // Bubbled lostpointercapture from a child must NOT cancel the thumb drag.
    await act(async () => {
      fireEvent(child, new Event("lostpointercapture", { bubbles: true }))
      fireEvent.pointerMove(thumb, { pointerId: 7, buttons: 1, clientY: 90 })
    })
    expect(viewport.scrollTop).toBe(400)
    expect(scrollbar).toHaveAttribute("data-scrolling")

    // Direct lostpointercapture on the thumb cleans up drag state.
    await act(async () => {
      const lost = new Event("lostpointercapture", { bubbles: true })
      Object.defineProperty(lost, "pointerId", { value: 7 })
      fireEvent(thumb, lost)
      fireEvent.pointerMove(thumb, { pointerId: 7, buttons: 1, clientY: 130 })
    })
    expect(scrollbar).not.toHaveAttribute("data-scrolling")
    expect(viewport.scrollTop).toBe(400)
  })

  it("omits runtime scrollbar style elements under CSPProvider while globals.css covers .base-ui-disable-scrollbar", async () => {
    const view = render(
      <CSPProvider disableStyleElements>
        <ScrollArea className="h-40 w-40" viewportProps={{ "data-testid": "csp-viewport" }}>
          <div className="h-96">Tall content</div>
        </ScrollArea>
      </CSPProvider>,
    )

    await act(async () => {
      await Promise.resolve()
    })

    const viewport = view.getByTestId("csp-viewport")
    expect(viewport).toHaveClass("base-ui-disable-scrollbar", "scrollbar-none")
    expect(view.container.querySelector("style")).toBeNull()
    expect(globalsCss).toMatch(/\.base-ui-disable-scrollbar\s*\{[^}]*scrollbar-width:\s*none/)
    expect(globalsCss).toMatch(/\.base-ui-disable-scrollbar::-webkit-scrollbar\s*\{[^}]*display:\s*none/)
    expect(rootLayoutSource).toContain("<CSPProvider disableStyleElements>")
  })

  it("defers initial scroll geometry reads until ResizeObserver delivers post-layout dimensions", async () => {
    const tracker = installResizeObserverTracker()

    let scrollHeightReads = 0
    const view = render(
      <ScrollAreaRoot className="h-50 w-40">
        <ScrollAreaViewport data-testid="ro-viewport">
          <ScrollAreaContent data-testid="ro-content">
            <div>Content</div>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>,
    )

    const viewport = view.getByTestId("ro-viewport")
    defineViewportSize(viewport, {
      scrollHeight: () => {
        scrollHeightReads += 1
        return 800
      },
    })

    await act(async () => {
      await Promise.resolve()
    })
    expect(scrollHeightReads).toBe(0)

    const viewportObserver = tracker.forTarget(viewport)
    expect(viewportObserver).toBeDefined()
    await act(async () => {
      viewportObserver!.callback([], {} as ResizeObserver)
    })
    await flushFrame()
    expect(scrollHeightReads).toBeGreaterThan(0)
    const scrollbar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')
    const thumb = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')
    expect(scrollbar).not.toBeNull()
    expect(thumb).not.toBeNull()

    Object.defineProperty(scrollbar!, "offsetHeight", { configurable: true, value: 200 })
    const scrollbarObserver = tracker.forTarget(scrollbar!)
    expect(scrollbarObserver).toBeDefined()
    await act(async () => {
      scrollbarObserver!.callback([], {} as ResizeObserver)
    })
    await flushIdleResize()
    expect(thumb!.style.height).toBe("50px")
    expect(thumb!.style.transform).toBe("translate3d(0,0px,0)")
  })

  it("batches geometry reads before thumb style writes across concurrent ScrollAreas", async () => {
    const tracker = installResizeObserverTracker()

    const view = render(
      <>
        <ScrollAreaRoot className="h-50 w-40">
          <ScrollAreaViewport data-testid="vp-a">
            <ScrollAreaContent><div>A</div></ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar keepMounted orientation="vertical" />
        </ScrollAreaRoot>
        <ScrollAreaRoot className="h-50 w-40">
          <ScrollAreaViewport data-testid="vp-b">
            <ScrollAreaContent><div>B</div></ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar keepMounted orientation="vertical" />
        </ScrollAreaRoot>
      </>,
    )

    const order: string[] = []
    const [vpA, vpB] = [view.getByTestId("vp-a"), view.getByTestId("vp-b")]
    const thumbs = view.container.querySelectorAll<HTMLElement>('[data-slot="scroll-area-thumb"]')
    const bars = view.container.querySelectorAll<HTMLElement>('[data-slot="scroll-area-scrollbar"]')

    for (const [label, vp, bar, thumb] of [
      ["a", vpA, bars[0]!, thumbs[0]!],
      ["b", vpB, bars[1]!, thumbs[1]!],
    ] as const) {
      defineViewportSize(vp, {
        scrollHeight: () => {
          order.push(`read:${label}`)
          return 1000
        },
      })
      Object.defineProperty(bar, "offsetHeight", { configurable: true, value: 200 })
      const origSet = thumb.style.setProperty.bind(thumb.style)
      vi.spyOn(thumb.style, "height", "set").mockImplementation((value) => {
        order.push(`write:${label}`)
        origSet("height", value)
      })
    }

    const obsA = tracker.forTarget(vpA)!
    const obsB = tracker.forTarget(vpB)!
    await act(async () => {
      obsA.callback([], {} as ResizeObserver)
      obsB.callback([], {} as ResizeObserver)
    })
    await flushFrame()

    const firstWrite = order.findIndex((entry) => entry.startsWith("write:"))
    const lastRead = order.findLastIndex((entry) => entry.startsWith("read:"))
    expect(firstWrite).toBeGreaterThan(-1)
    expect(lastRead).toBeLessThan(firstWrite)
  })

  it("toggles data-scrolling and data-overflow-y-end imperatively without re-rendering ScrollAreaRoot on scroll", async () => {
    let rootCommits = 0
    function CountingRoot(props: React.ComponentProps<"div">) {
      React.useEffect(() => { rootCommits += 1 })
      return <div {...props} />
    }
    const view = render(
      <ScrollAreaRoot className="h-50 w-40" render={<CountingRoot />}>
        <ScrollAreaViewport data-testid="imperative-viewport">
          <ScrollAreaContent><div className="h-240">Tall content</div></ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>,
    )
    const root = view.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!
    const viewport = view.getByTestId("imperative-viewport")
    defineViewportSize(viewport, { scrollHeight: 1200 })

    await act(async () => { viewport.scrollTop = 1000; fireEvent.scroll(viewport); await Promise.resolve() })
    expect(root).not.toHaveAttribute("data-overflow-y-end")
    expect(root).toHaveAttribute("data-scrolling")

    const commitsAtBottom = rootCommits
    await act(async () => { viewport.scrollTop = 980; fireEvent.scroll(viewport); await Promise.resolve() })
    expect(root).toHaveAttribute("data-overflow-y-end")
    expect(viewport).toHaveAttribute("data-overflow-y-end")
    expect(rootCommits).toBe(commitsAtBottom)

    await act(async () => { viewport.scrollTop = 1000; fireEvent.scroll(viewport); await Promise.resolve() })
    expect(root).not.toHaveAttribute("data-overflow-y-end")
    expect(rootCommits).toBe(commitsAtBottom)
  })

  it("caches viewport/track dimensions across rAF-coalesced scrolls, invalidates on empty-entries ResizeObserver and scrollbar mount, and keeps drag synchronous", async () => {
    const tracker = installResizeObserverTracker()

    const pendingRafs = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      pendingRafs.delete(id)
    }) as typeof cancelAnimationFrame

    try {
      let rootCommits = 0
      function CountingRoot(props: React.ComponentProps<"div">) {
        React.useEffect(() => { rootCommits += 1 })
        return <div {...props} />
      }
      const view = render(
        <ScrollAreaRoot className="h-50 w-40" render={<CountingRoot />}>
          <ScrollAreaViewport data-testid="raf-viewport">
            <ScrollAreaContent><div>Tall content</div></ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar orientation="vertical" />
        </ScrollAreaRoot>,
      )

      const root = view.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!
      const viewport = view.getByTestId("raf-viewport")
      let clientHeight = 200
      let scrollHeight = 1000
      let clientHeightReads = 0
      let scrollHeightReads = 0
      defineViewportSize(viewport, {
        clientHeight: () => { clientHeightReads += 1; return clientHeight },
        scrollHeight: () => { scrollHeightReads += 1; return scrollHeight },
      })

      const flushRafAndPostFrame = async () => {
        await act(async () => {
          while (pendingRafs.size > 0) {
            for (const [id, cb] of Array.from(pendingRafs.entries())) {
              pendingRafs.delete(id)
              cb(performance.now())
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      }

      // Initial ResizeObserver reveals vertical scrollbar and caches viewport clientHeight on the next frame.
      const vpObs = tracker.forTarget(viewport)!
      act(() => { vpObs.callback([], {} as ResizeObserver) })
      await flushRafAndPostFrame()
      const scrollbar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')!
      const thumb = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
      expect(scrollbar).not.toBeNull()

      let trackHeight = 200
      let trackHeightReads = 0
      Object.defineProperty(scrollbar, "offsetHeight", {
        configurable: true,
        get() { trackHeightReads += 1; return trackHeight },
      })
      Object.defineProperty(thumb, "offsetHeight", { configurable: true, value: 40 })

      // ScrollBar mount bound ref invalidated trackHeight -> first rAF scroll reads fresh trackHeight once.
      const commitsAfterReveal = rootCommits
      clientHeightReads = 0
      scrollHeightReads = 0
      trackHeightReads = 0

      // Multiple wheel ticks coalesce into a single rAF callback.
      act(() => {
        viewport.scrollTop = 100
        fireEvent.scroll(viewport)
        viewport.scrollTop = 200
        fireEvent.scroll(viewport)
        viewport.scrollTop = 400
        fireEvent.scroll(viewport)
      })
      expect(root).toHaveAttribute("data-scrolling")
      expect(pendingRafs.size).toBe(1)
      expect(scrollHeightReads).toBe(0)

      await flushRafAndPostFrame()
      expect(scrollHeightReads).toBe(1)
      expect(clientHeightReads).toBe(0)
      expect(trackHeightReads).toBe(1)
      expect(thumb.style.transform).toBe("translate3d(0,80px,0)")
      expect(root).toHaveAttribute("data-overflow-y-start")
      expect(root).toHaveAttribute("data-overflow-y-end")
      expect(rootCommits).toBe(commitsAfterReveal)

      // Subsequent scroll with dynamic scrollHeight growth reads fresh scrollHeight but 0 clientHeight/trackHeight.
      scrollHeight = 1200
      scrollHeightReads = 0
      clientHeightReads = 0
      trackHeightReads = 0
      act(() => {
        viewport.scrollTop = 500
        fireEvent.scroll(viewport)
      })
      await flushRafAndPostFrame()
      expect(scrollHeightReads).toBe(1)
      expect(clientHeightReads).toBe(0)
      expect(trackHeightReads).toBe(0)
      expect(thumb.style.height).toBe("33px")

      // Empty-entries ResizeObserver invalidates cached clientHeight and trackHeight after the idle coalesce window.
      clientHeight = 250
      trackHeight = 250
      await act(async () => {
        vpObs.callback([], {} as ResizeObserver)
        await new Promise((resolve) => setTimeout(resolve, 110))
      })
      await flushRafAndPostFrame()
      expect(clientHeightReads).toBe(1)
      expect(trackHeightReads).toBe(1)
      expect(thumb.style.height).toBe("52px")

      // Pointer drag updates viewport and thumb synchronously without waiting for rAF.
      thumb.setPointerCapture = vi.fn()
      thumb.releasePointerCapture = vi.fn()
      thumb.hasPointerCapture = vi.fn(() => true)
      act(() => {
        fireEvent.pointerDown(thumb, { button: 0, pointerId: 1, clientY: 10 })
        fireEvent.pointerMove(thumb, { pointerId: 1, buttons: 1, clientY: 50 })
      })
      expect(pendingRafs.size).toBe(0)
      expect(viewport.scrollTop).toBeGreaterThan(500)
      expect(rootCommits).toBe(commitsAfterReveal)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
    }
  })

  it("reveals horizontal scrollbar on overflowing children, honors padded viewports, and tracks programmatic scrollTop updates", async () => {
    const tracker = installResizeObserverTracker()

    const view = render(
      <ScrollAreaRoot className="h-50 w-50">
        <ScrollAreaViewport data-testid="geom-viewport" className="py-4">
          <ScrollAreaContent data-testid="geom-content">
            <pre>Wide overflowing table / code block</pre>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" />
        <ScrollBar orientation="horizontal" />
      </ScrollAreaRoot>,
    )

    const root = view.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!
    const viewport = view.getByTestId("geom-viewport")
    const content = view.getByTestId("geom-content")
    let scrollHeight = 600
    let scrollTop = 0
    // Padded viewport: clientHeight (232) > contentRect.height (200); child overflows horizontally (scrollWidth=500).
    defineViewportSize(viewport, {
      clientHeight: 232,
      scrollHeight: () => scrollHeight,
      scrollWidth: 500,
    })
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => { scrollTop = v },
    })

    const vpObs = tracker.forTarget(viewport)!
    const contentObs = tracker.forTarget(content)!
    // Deliver realistic ResizeObserver entries with padded contentRect and content borderBox === viewport width.
    vpObs.callback([{ contentRect: { width: 200, height: 200 } } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    contentObs.callback([{
      contentRect: { width: 200, height: 600 },
      borderBoxSize: [{ inlineSize: 200, blockSize: 600 }],
    } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    await flushFrame()

    // (a) Horizontal scrollbar + overflow edge must mount despite content borderBoxSize === clientWidth.
    const hBar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]')
    const vBar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]')
    expect(hBar).not.toBeNull()
    expect(vBar).not.toBeNull()
    expect(root).toHaveAttribute("data-overflow-x-end")
    expect(root).toHaveAttribute("data-overflow-y-end")

    // (b) Vertical thumb height must use padded clientHeight (232 / 600 * 232 = 90px), NOT contentRect (200).
    Object.defineProperty(vBar!, "offsetHeight", { configurable: true, value: 232 })
    const vThumb = vBar!.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
    tracker.forTarget(vBar!)!.callback([], {} as ResizeObserver)
    await flushIdleResize()
    expect(vThumb.style.height).toBe("90px")

    // (c) Programmatic scrollTop jump + content shrink without a scroll event updates thumb & edges.
    scrollTop = 168
    scrollHeight = 400
    contentObs.callback([{
      contentRect: { width: 200, height: 400 },
      borderBoxSize: [{ inlineSize: 200, blockSize: 400 }],
    } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    await flushIdleResize()
    expect(root).toHaveAttribute("data-overflow-y-start")
    expect(root).not.toHaveAttribute("data-overflow-y-end")
    expect(vThumb.style.transform).not.toBe("translate3d(0,0px,0)")
  })

  it("flushes initial mount and scroll on next frame, coalesces per-instance idle ResizeObserver bursts without starving siblings, and flushes on hover", async () => {
    vi.useFakeTimers()
    const tracker = installResizeObserverTracker()
    const view = render(
      <>
        <ScrollAreaRoot className="h-50 w-40">
          <ScrollAreaViewport data-testid="vp-stream"><ScrollAreaContent data-testid="ct-stream"><div>A</div></ScrollAreaContent></ScrollAreaViewport>
          <ScrollBar orientation="vertical" />
        </ScrollAreaRoot>
        <ScrollAreaRoot className="h-50 w-40">
          <ScrollAreaViewport data-testid="vp-sibling"><ScrollAreaContent data-testid="ct-sibling"><div>B</div></ScrollAreaContent></ScrollAreaViewport>
          <ScrollBar orientation="vertical" />
        </ScrollAreaRoot>
      </>,
    )
    const [rootA, rootB] = view.container.querySelectorAll<HTMLElement>('[data-slot="scroll-area"]')
    const [vpA, vpB] = [view.getByTestId("vp-stream"), view.getByTestId("vp-sibling")]
    const [ctA, ctB] = [view.getByTestId("ct-stream"), view.getByTestId("ct-sibling")]
    let hA = 600, hB = 600, readsA = 0, readsB = 0
    for (const [vp, getH, onRead] of [[vpA, () => hA, () => { readsA += 1 }], [vpB, () => hB, () => { readsB += 1 }]] as const) {
      defineViewportSize(vp, { scrollHeight: () => { onRead(); return getH() } })
    }
    const obsA = tracker.forTarget(ctA)!
    const obsB = tracker.forTarget(ctB)!

    // (a) Initial mount and programmatic scrollTop + scroll defer past Frame 1 passive commits
    // and update overflow edges after Frame 2 paint (no 96ms idle delay).
    await act(async () => {
      obsA.callback([{ contentRect: { width: 200, height: hA } } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      obsB.callback([{ contentRect: { width: 200, height: hB } } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      await vi.advanceTimersByTimeAsync(18)
    })
    expect(readsA).toBe(0)
    expect(readsB).toBe(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(rootA!).toHaveAttribute("data-overflow-y-end")
    expect(rootB!).toHaveAttribute("data-overflow-y-end")
    await act(async () => {
      vpB.scrollTop = 40
      fireEvent.scroll(vpB)
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(rootB!).toHaveAttribute("data-overflow-y-start")

    // (b) 8 rapid idle ResizeObserver bursts on A coalesce into 1 read and NEVER starve B's independent deadline.
    readsA = 0; readsB = 0; hB = 200
    await act(async () => { obsB.callback([{ contentRect: { width: 200, height: hB } } as unknown as ResizeObserverEntry], {} as ResizeObserver) })
    for (let tick = 1; tick <= 8; tick += 1) {
      hA = 600 + tick * 80
      await act(async () => {
        obsA.callback([{ contentRect: { width: 200, height: hA } } as unknown as ResizeObserverEntry], {} as ResizeObserver)
        await vi.advanceTimersByTimeAsync(18)
      })
    }
    expect(readsA).toBe(0)
    expect(readsB).toBe(1)
    expect(rootB!).not.toHaveAttribute("data-overflow-y-end")
    await act(async () => { await vi.advanceTimersByTimeAsync(120) })
    expect(readsA).toBe(1)

    // (c) Hovering flushes a pending idle resize immediately; subsequent resizes while already
    // hovering defer across Frame 1 via rAF instead of forcing a 0-frame post-message layout read.
    readsA = 0; hA = 1600
    await act(async () => {
      obsA.callback([{ contentRect: { width: 200, height: hA } } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      await vi.advanceTimersByTimeAsync(16)
    })
    expect(readsA).toBe(0)
    await act(async () => { fireEvent.pointerEnter(rootA!, { pointerType: "mouse" }) })
    expect(readsA).toBe(1)

    readsA = 0; hA = 1800
    await act(async () => {
      obsA.callback([{ contentRect: { width: 200, height: hA } } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      await vi.advanceTimersByTimeAsync(18)
    })
    expect(readsA).toBe(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(readsA).toBe(1)

    // (d) A nextFrame task on A never flushes early on B's already-armed 1-frame scroll flush, and unmount cancels pending nextFrame rAF cleanly.
    readsA = 0; readsB = 0; hA = 2000
    await act(async () => {
      vpB.scrollTop = 80; fireEvent.scroll(vpB)
      obsA.callback([{ contentRect: { width: 200, height: hA } } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      await vi.advanceTimersByTimeAsync(18)
    })
    expect([readsB, readsA]).toEqual([1, 0])
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })
    expect(readsA).toBe(1)
    await act(async () => {
      obsA.callback([{ contentRect: { width: 200, height: 2200 } } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      view.unmount()
    })
  })

  it("does not cancel a surviving sibling ScrollArea batch timer when another ScrollArea unmounts after rAF snapshot", async () => {
    vi.useFakeTimers()
    installResizeObserverTracker()

    let readsA = 0
    let readsB = 0
    let showA = true
    const renderPair = () => (
      <>
        {showA ? (
          <ScrollArea className="h-50 w-40" viewportProps={{ "data-testid": "sib-vp-a" }}>
            <div>A</div>
          </ScrollArea>
        ) : null}
        <ScrollArea className="h-50 w-40" viewportProps={{ "data-testid": "sib-vp-b" }}>
          <div>B</div>
        </ScrollArea>
      </>
    )

    const view = render(renderPair())
    const vpA = view.getByTestId("sib-vp-a")
    const vpB = view.getByTestId("sib-vp-b")
    const rootB = vpB.closest('[data-slot="scroll-area"]')!
    defineViewportSize(vpA, {
      scrollHeight: () => {
        readsA += 1
        return 800
      },
    })
    defineViewportSize(vpB, {
      scrollHeight: () => {
        readsB += 1
        return 800
      },
    })

    // Queue both A and B into the same rAF frame, let rAF snapshot them into setTimeout(0),
    // then unmount A BEFORE setTimeout(0) fires. B must still flush cleanly.
    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    await act(async () => {
      vpA.scrollTop = 30
      vpB.scrollTop = 60
      fireEvent.scroll(vpA)
      fireEvent.scroll(vpB)
    })
    // Run the nextFrame rAF + frame-flush rAF so tasks are snapshotted into setTimeout(0).
    await act(async () => {
      while (rafQueue.length > 0) {
        const next = rafQueue.shift()!
        next(16)
      }
    })
    expect([readsA, readsB]).toEqual([0, 0])

    // Unmount A while the shared setTimeout(0) batch is still pending.
    showA = false
    view.rerender(renderPair())

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(readsA).toBe(0)
    expect(readsB).toBe(1)
    expect(rootB).toHaveAttribute("data-overflow-y-start")
    view.unmount()
  })

  it("flushes the rAF batch once via post-layout ResizeObserver and cancels the fallback timer", async () => {
    vi.useFakeTimers()
    let disconnectedRootObservers = 0
    const rootCallbacks: ResizeObserverCallback[] = []
    vi.stubGlobal("ResizeObserver", class {
      private readonly cb: ResizeObserverCallback
      private observingRoot = false
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe(target: Element) {
        if (target === document.documentElement) {
          this.observingRoot = true
          rootCallbacks.push(this.cb)
        }
      }
      disconnect() {
        if (this.observingRoot) disconnectedRootObservers += 1
      }
      unobserve() {}
    })

    let reads = 0
    const view = render(
      <ScrollArea className="h-50 w-40" viewportProps={{ "data-testid": "ro-flush-vp" }}>
        <div>Body</div>
      </ScrollArea>,
    )
    const vp = view.getByTestId("ro-flush-vp")
    const root = vp.closest('[data-slot="scroll-area"]')!
    defineViewportSize(vp, {
      scrollHeight: () => {
        reads += 1
        return 800
      },
    })

    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    await act(async () => {
      vp.scrollTop = 40
      fireEvent.scroll(vp)
      while (rafQueue.length > 0) rafQueue.shift()!(16)
    })
    expect(reads).toBe(0)
    expect(rootCallbacks).toHaveLength(1)

    // Delivering the post-layout ResizeObserver flushes once and cancels setTimeout(0).
    await act(async () => {
      rootCallbacks[0]!([], {} as ResizeObserver)
      rootCallbacks[0]!([], {} as ResizeObserver)
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(reads).toBe(1)
    expect(disconnectedRootObservers).toBe(1)
    expect(root).toHaveAttribute("data-overflow-y-start")
    view.unmount()
  })

  it("subtracts vertical and horizontal track padding and border from thumb geometry, drag travel, and track clicks", async () => {
    const view = render(
      <ScrollAreaRoot className="h-50 w-50">
        <ScrollAreaViewport data-testid="padded-viewport">
          <ScrollAreaContent>
            <div>Overflowing content</div>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar keepMounted orientation="vertical" className="py-2" />
        <ScrollBar keepMounted orientation="horizontal" />
      </ScrollAreaRoot>,
    )

    const viewport = view.getByTestId("padded-viewport")
    defineViewportSize(viewport, {
      clientHeight: 200,
      scrollHeight: 1000,
      clientWidth: 200,
      scrollWidth: 1000,
    })

    const vBar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]')!
    const vThumb = vBar.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
    const hBar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]')!
    const hThumb = hBar.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!

    // Vertical: 200px outer track, asymmetric padding (3px top, 9px bottom) + border (1px top, 2px bottom) = 15px inset -> 185px inner track.
    // Horizontal: 200px outer track, padding (2px left, 2px right) + border (1px left, 3px right) = 8px inset -> 192px inner track.
    vBar.style.paddingTop = "3px"
    vBar.style.paddingBottom = "9px"
    vBar.style.borderTopWidth = "1px"
    vBar.style.borderBottomWidth = "2px"
    hBar.style.paddingLeft = "2px"
    hBar.style.paddingRight = "2px"
    hBar.style.borderLeftWidth = "1px"
    hBar.style.borderRightWidth = "3px"

    Object.defineProperty(vBar, "offsetHeight", { configurable: true, value: 200 })
    Object.defineProperty(hBar, "offsetWidth", { configurable: true, value: 200 })
    vBar.getBoundingClientRect = () => ({
      top: 10,
      bottom: 210,
      left: 0,
      right: 10,
      height: 200,
      width: 10,
      x: 0,
      y: 10,
      toJSON: () => ({}),
    })
    hBar.getBoundingClientRect = () => ({
      top: 200,
      bottom: 210,
      left: 20,
      right: 220,
      height: 10,
      width: 200,
      x: 20,
      y: 200,
      toJSON: () => ({}),
    })

    // Scroll to bottom-right maxScroll (800, 800):
    // Vertical innerTrack = 185, thumbHeight = round(200/1000 * 185) = 37, maxThumbOffsetY = 185 - 37 = 148.
    // Horizontal innerTrack = 192, thumbWidth = round(200/1000 * 192) = 38, maxThumbOffsetX = 192 - 38 = 154.
    await act(async () => {
      viewport.scrollTop = 800
      viewport.scrollLeft = 800
      fireEvent.scroll(viewport)
      await Promise.resolve()
    })
    expect(vThumb.style.height).toBe("37px")
    expect(vThumb.style.transform).toBe("translate3d(0,148px,0)")
    expect(hThumb.style.width).toBe("38px")
    expect(hThumb.style.transform).toBe("translate3d(154px,0,0)")

    Object.defineProperty(vThumb, "offsetHeight", { configurable: true, value: 37 })
    Object.defineProperty(hThumb, "offsetWidth", { configurable: true, value: 38 })
    vThumb.setPointerCapture = vi.fn()
    vThumb.releasePointerCapture = vi.fn()
    vThumb.hasPointerCapture = vi.fn(() => true)
    hThumb.setPointerCapture = vi.fn()
    hThumb.releasePointerCapture = vi.fn()
    hThumb.hasPointerCapture = vi.fn(() => true)

    // Drag vertical thumb from top (0) by exact maxThumbOffset (148px) -> reaches exact maxScroll (800).
    viewport.scrollTop = 0
    await act(async () => {
      fireEvent.pointerDown(vThumb, { button: 0, pointerId: 1, clientY: 20 })
      fireEvent.pointerMove(vThumb, { pointerId: 1, buttons: 1, clientY: 168 })
      fireEvent.pointerUp(vThumb, { pointerId: 1 })
    })
    expect(viewport.scrollTop).toBe(800)
    expect(vThumb.style.transform).toBe("translate3d(0,148px,0)")

    // Drag horizontal thumb from left (0) by exact maxThumbOffset (154px) -> reaches exact maxScroll (800).
    viewport.scrollLeft = 0
    await act(async () => {
      fireEvent.pointerDown(hThumb, { button: 0, pointerId: 2, clientX: 30 })
      fireEvent.pointerMove(hThumb, { pointerId: 2, buttons: 1, clientX: 184 })
      fireEvent.pointerUp(hThumb, { pointerId: 2 })
    })
    expect(viewport.scrollLeft).toBe(800)
    expect(hThumb.style.transform).toBe("translate3d(154px,0,0)")

    // Track pointerdown accounts for insetStart (4px vertical, 3px horizontal) and insetEnd (11px vertical, 5px horizontal).
    // Vertical start center = rect.top(10) + insetStart(4) + thumb/2(18.5) = 32.5 -> ratio 0.
    // Vertical mid center = 32.5 + 148 / 2 = 106.5 -> ratio 0.5 -> scrollTop 400.
    // Vertical end center = rect.bottom(210) - insetEnd(11) - thumb/2(18.5) = 180.5 -> ratio 1 -> scrollTop 800.
    await act(async () => {
      fireEvent.pointerDown(vBar, { button: 0, clientY: 32.5 })
    })
    expect(viewport.scrollTop).toBe(0)
    await act(async () => {
      fireEvent.pointerDown(vBar, { button: 0, clientY: 106.5 })
    })
    expect(viewport.scrollTop).toBe(400)
    await act(async () => {
      fireEvent.pointerDown(vBar, { button: 0, clientY: 180.5 })
    })
    expect(viewport.scrollTop).toBe(800)

    // Horizontal start center = rect.left(20) + insetStart(3) + thumb/2(19) = 42 -> ratio 0.
    // Horizontal mid center = 42 + 154 / 2 = 119 -> ratio 0.5 -> scrollLeft 400.
    // Horizontal end center = rect.right(220) - insetEnd(5) - thumb/2(19) = 196 -> ratio 1 -> scrollLeft 800.
    await act(async () => {
      fireEvent.pointerDown(hBar, { button: 0, clientX: 42 })
    })
    expect(viewport.scrollLeft).toBe(0)
    await act(async () => {
      fireEvent.pointerDown(hBar, { button: 0, clientX: 119 })
    })
    expect(viewport.scrollLeft).toBe(400)
    await act(async () => {
      fireEvent.pointerDown(hBar, { button: 0, clientX: 196 })
    })
    expect(viewport.scrollLeft).toBe(800)
  })

  it("caches track insets with zero getComputedStyle calls on warm scrolls and drag moves, and invalidates on resize", async () => {
    const tracker = installResizeObserverTracker()
    const view = render(
      <ScrollAreaRoot className="h-50 w-40">
        <ScrollAreaViewport data-testid="cache-inset-viewport">
          <ScrollAreaContent>
            <div>Scrollable content</div>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" className="py-2" />
      </ScrollAreaRoot>,
    )

    const viewport = view.getByTestId("cache-inset-viewport")
    defineViewportSize(viewport, { clientHeight: 200, scrollHeight: 1000 })

    const vpObs = tracker.forTarget(viewport)!
    await act(async () => {
      vpObs.callback([], {} as ResizeObserver)
    })
    await flushFrame()

    const vBar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')!
    const vThumb = vBar.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
    expect(vBar).not.toBeNull()

    vBar.style.paddingTop = "8px"
    vBar.style.paddingBottom = "8px"
    Object.defineProperty(vBar, "offsetHeight", { configurable: true, value: 200 })

    const computedStyleSpy = vi.spyOn(window, "getComputedStyle")

    // First scroll after scrollbar mount reads computed style once and caches inner track height (200 - 16 = 184).
    await act(async () => {
      viewport.scrollTop = 800
      fireEvent.scroll(viewport)
    })
    await flushFrame()
    expect(computedStyleSpy).toHaveBeenCalledTimes(1)
    expect(vThumb.style.height).toBe("37px")
    expect(vThumb.style.transform).toBe("translate3d(0,147px,0)")

    // Subsequent warm scrolls perform zero getComputedStyle reads.
    computedStyleSpy.mockClear()
    await act(async () => {
      viewport.scrollTop = 400
      fireEvent.scroll(viewport)
    })
    await flushFrame()
    await act(async () => {
      viewport.scrollTop = 200
      fireEvent.scroll(viewport)
    })
    await flushFrame()
    expect(computedStyleSpy).not.toHaveBeenCalled()

    // Thumb pointermove dragging performs zero getComputedStyle reads.
    Object.defineProperty(vThumb, "offsetHeight", { configurable: true, value: 37 })
    vThumb.setPointerCapture = vi.fn()
    vThumb.releasePointerCapture = vi.fn()
    vThumb.hasPointerCapture = vi.fn(() => true)
    await act(async () => {
      fireEvent.pointerDown(vThumb, { button: 0, pointerId: 3, clientY: 50 })
    })
    computedStyleSpy.mockClear()
    await act(async () => {
      fireEvent.pointerMove(vThumb, { pointerId: 3, buttons: 1, clientY: 80 })
      fireEvent.pointerMove(vThumb, { pointerId: 3, buttons: 1, clientY: 110 })
      fireEvent.pointerUp(vThumb, { pointerId: 3 })
    })
    expect(computedStyleSpy).not.toHaveBeenCalled()

    // Scrollbar ResizeObserver invalidates cached insets and picks up updated padding.
    vBar.style.paddingTop = "2px"
    vBar.style.paddingBottom = "2px"
    computedStyleSpy.mockClear()
    const barObs = tracker.forTarget(vBar)!
    await act(async () => {
      barObs.callback([], {} as ResizeObserver)
    })
    await flushIdleResize()
    expect(computedStyleSpy).toHaveBeenCalledTimes(1)
    // Inner track is now 200 - 4 = 196 -> thumbHeight = round(200/1000 * 196) = 39.
    expect(vThumb.style.height).toBe("39px")
  })

  it("handles NaN/empty styles, padding exceeding track size, and tracks shorter than the minimum thumb size", async () => {
    const view = render(
      <ScrollAreaRoot className="h-50 w-40">
        <ScrollAreaViewport data-testid="edge-viewport">
          <ScrollAreaContent>
            <div>Tall content</div>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar keepMounted orientation="vertical" />
      </ScrollAreaRoot>,
    )

    const viewport = view.getByTestId("edge-viewport")
    defineViewportSize(viewport, { clientHeight: 200, scrollHeight: 1000 })
    const vBar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')!
    const vThumb = vBar.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!

    // (a) Non-numeric / empty computed style values safely fall back to 0.
    let fakeStyle: Record<string, string> = {
      paddingTop: "",
      paddingBottom: "auto",
      borderTopWidth: "NaN",
      borderBottomWidth: "",
    }
    vi.spyOn(window, "getComputedStyle").mockImplementation(() => fakeStyle as unknown as CSSStyleDeclaration)
    Object.defineProperty(vBar, "offsetHeight", { configurable: true, value: 200 })

    await act(async () => {
      viewport.scrollTop = 800
      fireEvent.scroll(viewport)
      await Promise.resolve()
    })
    expect(vThumb.style.height).toBe("40px")
    expect(vThumb.style.transform).toBe("translate3d(0,160px,0)")

    // (b) Track shorter than MIN_THUMB_SIZE_PX (24px outer - 16px padding = 8px inner) clamps thumb to 8px with 0px offset.
    Object.defineProperty(vBar, "offsetHeight", { configurable: true, value: 24 })
    fakeStyle = {
      paddingTop: "8px",
      paddingBottom: "8px",
      borderTopWidth: "0px",
      borderBottomWidth: "0px",
    }
    await act(async () => {
      viewport.scrollTop = 800
      fireEvent.scroll(viewport)
      await Promise.resolve()
    })
    expect(vThumb.style.height).toBe("8px")
    expect(vThumb.style.transform).toBe("translate3d(0,0px,0)")

    // (c) Padding exceeding track height clamps inner track to 0 without negative height or NaN.
    Object.defineProperty(vBar, "offsetHeight", { configurable: true, value: 12 })
    fakeStyle = {
      paddingTop: "10px",
      paddingBottom: "10px",
      borderTopWidth: "0px",
      borderBottomWidth: "0px",
    }
    vThumb.style.height = ""
    vThumb.style.transform = ""
    await act(async () => {
      viewport.scrollTop = 800
      fireEvent.scroll(viewport)
      await Promise.resolve()
    })
    expect(vThumb.style.height).toBe("")
    expect(vThumb.style.transform).toBe("")
  })
})
