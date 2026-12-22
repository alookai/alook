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
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = []
    vi.stubGlobal("ResizeObserver", class {
      private readonly entry: { callback: ResizeObserverCallback; targets: Element[] }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] }
        observers.push(this.entry)
      }
      observe(target: Element) {
        this.entry.targets.push(target)
      }
      disconnect() {}
      unobserve() {}
    })

    let scrollHeight = 120
    const clientHeight = 200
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
    Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => clientHeight })
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => scrollHeight })
    Object.defineProperty(viewport, "clientWidth", { configurable: true, get: () => 200 })
    Object.defineProperty(viewport, "scrollWidth", { configurable: true, get: () => 200 })

    const contentObserver = observers.find((entry) => entry.targets.includes(content))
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
      Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 })
      Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1200 })
      Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 200 })
      Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 200 })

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
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 })
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 })
    Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 200 })
    Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 200 })

    await act(async () => {
      await Promise.resolve()
    })

    const scrollbar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')!
    const thumb = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
    Object.defineProperty(scrollbar, "offsetHeight", { configurable: true, value: 200 })
    Object.defineProperty(thumb, "offsetHeight", { configurable: true, value: 40 })
    thumb.setPointerCapture = vi.fn()
    thumb.releasePointerCapture = vi.fn()
    thumb.hasPointerCapture = vi.fn(() => true)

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
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 })
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 })
    Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 200 })
    Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 200 })

    await act(async () => {
      await Promise.resolve()
    })

    const scrollbar = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')!
    const thumb = view.container.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
    const child = document.createElement("span")
    thumb.appendChild(child)
    Object.defineProperty(scrollbar, "offsetHeight", { configurable: true, value: 200 })
    Object.defineProperty(thumb, "offsetHeight", { configurable: true, value: 40 })
    thumb.setPointerCapture = vi.fn()
    thumb.releasePointerCapture = vi.fn()
    thumb.hasPointerCapture = vi.fn(() => false)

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
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = []
    vi.stubGlobal("ResizeObserver", class {
      private readonly entry: { callback: ResizeObserverCallback; targets: Element[] }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] }
        observers.push(this.entry)
      }
      observe(target: Element) { this.entry.targets.push(target) }
      disconnect() {}
      unobserve() {}
    })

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
    Object.defineProperty(viewport, "scrollHeight", {
      configurable: true,
      get() {
        scrollHeightReads += 1
        return 800
      },
    })
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 })
    Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 200 })
    Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 200 })

    await act(async () => {
      await Promise.resolve()
    })
    expect(scrollHeightReads).toBe(0)

    const viewportObserver = observers.find((entry) => entry.targets.includes(viewport))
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
    const scrollbarObserver = observers.find((entry) => entry.targets.includes(scrollbar!))
    expect(scrollbarObserver).toBeDefined()
    await act(async () => {
      scrollbarObserver!.callback([], {} as ResizeObserver)
    })
    await flushIdleResize()
    expect(thumb!.style.height).toBe("50px")
    expect(thumb!.style.transform).toBe("translate3d(0,0px,0)")
  })

  it("batches geometry reads before thumb style writes across concurrent ScrollAreas", async () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = []
    vi.stubGlobal("ResizeObserver", class {
      private readonly entry: { callback: ResizeObserverCallback; targets: Element[] }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] }
        observers.push(this.entry)
      }
      observe(target: Element) { this.entry.targets.push(target) }
      disconnect() {}
      unobserve() {}
    })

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
      Object.defineProperty(vp, "scrollHeight", {
        configurable: true,
        get() { order.push(`read:${label}`); return 1000 },
      })
      Object.defineProperty(vp, "clientHeight", { configurable: true, value: 200 })
      Object.defineProperty(vp, "scrollWidth", { configurable: true, value: 200 })
      Object.defineProperty(vp, "clientWidth", { configurable: true, value: 200 })
      Object.defineProperty(bar, "offsetHeight", { configurable: true, value: 200 })
      const origSet = thumb.style.setProperty.bind(thumb.style)
      vi.spyOn(thumb.style, "height", "set").mockImplementation((value) => {
        order.push(`write:${label}`)
        origSet("height", value)
      })
    }

    const obsA = observers.find((entry) => entry.targets.includes(vpA))!
    const obsB = observers.find((entry) => entry.targets.includes(vpB))!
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
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 })
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1200 })
    Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 200 })
    Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 200 })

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
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = []
    vi.stubGlobal("ResizeObserver", class {
      private readonly entry: { callback: ResizeObserverCallback; targets: Element[] }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] }
        observers.push(this.entry)
      }
      observe(target: Element) { this.entry.targets.push(target) }
      disconnect() {}
      unobserve() {}
    })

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
      Object.defineProperty(viewport, "clientHeight", {
        configurable: true,
        get() { clientHeightReads += 1; return clientHeight },
      })
      Object.defineProperty(viewport, "scrollHeight", {
        configurable: true,
        get() { scrollHeightReads += 1; return scrollHeight },
      })
      Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 200 })
      Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 200 })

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
      const vpObs = observers.find((entry) => entry.targets.includes(viewport))!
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
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = []
    vi.stubGlobal("ResizeObserver", class {
      private readonly entry: { callback: ResizeObserverCallback; targets: Element[] }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] }
        observers.push(this.entry)
      }
      observe(target: Element) { this.entry.targets.push(target) }
      disconnect() {}
      unobserve() {}
    })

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
    // Padded viewport: clientHeight (232) > contentRect.height (200).
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 232 })
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => scrollHeight })
    Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 200 })
    // Child overflows horizontally (scrollWidth=500) even though ScrollAreaContent borderBoxSize === 200.
    Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 500 })
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => { scrollTop = v },
    })

    const vpObs = observers.find((e) => e.targets.includes(viewport))!
    const contentObs = observers.find((e) => e.targets.includes(content))!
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
    const vBarObs = observers.find((e) => e.targets.includes(vBar!))!
    vBarObs.callback([], {} as ResizeObserver)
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
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = []
    vi.stubGlobal("ResizeObserver", class {
      private readonly entry: { callback: ResizeObserverCallback; targets: Element[] }
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, targets: [] }; observers.push(this.entry) }
      observe(target: Element) { this.entry.targets.push(target) }
      disconnect() {}
      unobserve() {}
    })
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
      Object.defineProperty(vp, "clientHeight", { configurable: true, value: 200 })
      Object.defineProperty(vp, "scrollHeight", { configurable: true, get() { onRead(); return getH() } })
      Object.defineProperty(vp, "clientWidth", { configurable: true, value: 200 })
      Object.defineProperty(vp, "scrollWidth", { configurable: true, value: 200 })
    }
    const obsA = observers.find((e) => e.targets.includes(ctA))!
    const obsB = observers.find((e) => e.targets.includes(ctB))!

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
})
