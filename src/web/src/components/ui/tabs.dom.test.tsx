import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { StepNumber } from "./step-number"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs"

describe("Tabs nested orientation isolation", () => {
  it("keeps inner horizontal Tabs orientation isolated from an outer vertical Tabs ancestor", () => {
    render(
      <Tabs orientation="vertical" defaultValue="advanced">
        <TabsList aria-label="Outer vertical">
          <TabsTrigger value="advanced">Advanced</TabsTrigger>
        </TabsList>
        <TabsContent value="advanced">
          <Tabs orientation="horizontal" defaultValue="storage">
            <TabsList aria-label="Inner horizontal">
              <TabsTrigger value="storage">Storage</TabsTrigger>
              <TabsTrigger value="automation">Automation</TabsTrigger>
            </TabsList>
            <TabsContent value="storage">Storage panel</TabsContent>
            <TabsContent value="automation">Automation panel</TabsContent>
          </Tabs>
        </TabsContent>
      </Tabs>,
    )

    const outerList = screen.getByRole("tablist", { name: "Outer vertical" })
    const innerList = screen.getByRole("tablist", { name: "Inner horizontal" })
    const outerTab = screen.getByRole("tab", { name: "Advanced" })
    const innerTab = screen.getByRole("tab", { name: "Storage" })

    expect(outerList).toHaveAttribute("data-orientation", "vertical")
    expect(outerTab).toHaveAttribute("data-orientation", "vertical")
    expect(innerList).toHaveAttribute("data-orientation", "horizontal")
    expect(innerTab).toHaveAttribute("data-orientation", "horizontal")
  })

  it("emits canonical default/sm size contracts with overflow-visible list and alook-tab-touch triggers", () => {
    render(
      <div>
        <Tabs defaultValue="a">
          <TabsList aria-label="Default tabs">
            <TabsTrigger value="a">Alpha</TabsTrigger>
            <TabsTrigger value="b">Beta</TabsTrigger>
          </TabsList>
        </Tabs>
        <Tabs defaultValue="x">
          <TabsList size="sm" aria-label="Small tabs">
            <TabsTrigger value="x">Compact</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>,
    )

    const defaultList = screen.getByRole("tablist", { name: "Default tabs" })
    const smallList = screen.getByRole("tablist", { name: "Small tabs" })
    const alphaTab = screen.getByRole("tab", { name: "Alpha" })

    expect(defaultList).toHaveAttribute("data-size", "default")
    expect(defaultList).not.toHaveAttribute("data-variant")
    expect(defaultList).toHaveClass("group-data-horizontal/tabs:h-8", "p-0.5", "overflow-visible")
    expect(defaultList).not.toHaveClass("overflow-x-auto", "overflow-y-hidden", "p-0.75")

    expect(smallList).toHaveAttribute("data-size", "sm")
    expect(smallList).toHaveClass("group-data-horizontal/tabs:h-7", "p-0.5", "overflow-visible")

    expect(alphaTab).toHaveClass("alook-tab-touch")
    expect(alphaTab).toHaveAttribute("data-orientation", "horizontal")
  })

  it("keeps default-theme switch tab concentric with inset tactile rims and fine-pointer hover", () => {
    const css = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../brand/technostalgia.css"),
      "utf8",
    )

    const lightTokens = css.match(
      /\.alook-tn,\s*\.alook-tn\[data-tn-mode="light"\],\s*\.alook-tn \[data-tn-mode="light"\]\s*\{([^}]*)\}/,
    )?.[1] ?? ""
    const darkTokensRe = new RegExp(
      '\\.alook-tn\\[data-tn-mode="dark"\\],\\s*'
      + '\\[data-tn-mode="dark"\\] \\.alook-tn:not\\(\\[data-tn-mode="light"\\]\\),\\s*'
      + '\\.alook-tn \\[data-tn-mode="dark"\\]\\s*\\{([^}]*)\\}',
    )
    const darkTokens = css.match(darkTokensRe)?.[1] ?? ""

    const listRule = css.match(
      /\.alook-tn \[data-slot="tabs-list"\]:not\(\[data-orientation="vertical"\]\)\s*\{([^}]*)\}/,
    )?.[1] ?? ""
    expect(listRule).toMatch(/border-radius:\s*999px/)
    expect(listRule).toMatch(/var\(--tn-tabs-list-bg\)/)
    expect(listRule).toMatch(/var\(--tn-tabs-list-shadow\)/)
    expect(lightTokens).toMatch(/--tn-tabs-list-shadow:[\s\S]*inset 0 0 0 1px/)
    expect(darkTokens).toMatch(/--tn-tabs-list-shadow:[\s\S]*inset 0 0 0 1px/)
    expect(darkTokens).not.toMatch(/--tn-recessed-shadow/)
    expect(lightTokens).toContain("--tn-tabs-trigger-color:")
    expect(lightTokens).toContain("--tn-tabs-active-color:")
    expect(darkTokens).toContain("--tn-tabs-trigger-color:")
    expect(darkTokens).toContain("--tn-tabs-active-color:")
    for (const scopeTokens of [lightTokens, darkTokens]) {
      expect(scopeTokens).not.toMatch(/var\(--(?:muted|tn-body|tn-text|tn-muted|tn-neon)\)/)
    }

    const indicatorRule = css.match(/\.alook-tn \[data-slot="tabs-indicator"\]\s*\{([^}]*)\}/)?.[1] ?? ""
    expect(indicatorRule).toMatch(/border-radius:\s*999px/)
    expect(indicatorRule).toMatch(/var\(--tn-tabs-indicator-bg\)/)
    expect(indicatorRule).toMatch(/var\(--tn-tabs-indicator-shadow\)/)
    expect(lightTokens).toMatch(/--tn-tabs-indicator-shadow:[\s\S]*inset 0 0 0 1px[\s\S]*inset 0 -1px 0/)
    expect(lightTokens).not.toMatch(/0 1\.5px 0/)
    expect(darkTokens).toMatch(/--tn-tabs-indicator-shadow:[\s\S]*inset 0 0 0 1px[\s\S]*inset 0 -1px 0/)
    expect(darkTokens).not.toMatch(/0 1\.5px 0/)

    const hoverBlock = css.match(
      /@media \(hover: hover\) and \(pointer: fine\)\s*\{([\s\S]*?)\n\}/,
    )?.[1] ?? ""
    expect(hoverBlock).toContain('[data-slot="tabs-trigger"]:not(')
    expect(hoverBlock).toContain("[data-active]")
    expect(hoverBlock).toContain(":disabled")
    expect(hoverBlock).toContain('[aria-disabled="true"]')

    const reducedMotionBlock = css.match(
      /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*)\}\s*$/,
    )?.[1] ?? ""
    expect(reducedMotionBlock).toContain('[data-slot="tabs-trigger"] > svg')

    // Active tab must not use `box-shadow: none !important` so :focus-visible rings stay visible
    const activeTriggerBlock = css.match(
      /\.alook-tn \[data-slot="tabs-trigger"\]\[data-active\]\s*\{([^}]*)\}/,
    )?.[1] ?? ""
    expect(activeTriggerBlock).toMatch(/box-shadow:\s*none;/)
    expect(activeTriggerBlock).not.toMatch(/box-shadow:\s*none\s*!important/)

    const darkActiveTriggerBlock = css.match(
      /\.alook-tn\[data-tn-mode="dark"\] \[data-slot="tabs-trigger"\]\[data-active\],\s*\[data-tn-mode="dark"\] \.alook-tn:not\(\[data-tn-mode="light"\]\) \[data-slot="tabs-trigger"\]\[data-active\]\s*\{([^}]*)\}/,
    )?.[1] ?? ""
    expect(darkActiveTriggerBlock).not.toMatch(/box-shadow:/)
    expect(darkActiveTriggerBlock).not.toMatch(/background:/)
  })

  it("wraps horizontal TabsList in a glow-safe scroller when scrollable is set and skips vertical tabs", () => {
    const listRef = { current: null as HTMLDivElement | null }
    render(
      <div>
        <Tabs defaultValue="one">
          <TabsList
            ref={listRef}
            scrollable
            scrollClassName="shrink-0"
            aria-label="Scrollable horizontal"
            className="custom-list"
          >
            <TabsTrigger value="one">Question One</TabsTrigger>
            <TabsTrigger value="two">Question Two</TabsTrigger>
            <TabsTrigger value="three">Question Three</TabsTrigger>
          </TabsList>
        </Tabs>
        <Tabs orientation="vertical" defaultValue="v1">
          <TabsList scrollable aria-label="Vertical tabs">
            <TabsTrigger value="v1">Section One</TabsTrigger>
            <TabsTrigger value="v2">Section Two</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>,
    )

    const scrollableList = screen.getByRole("tablist", { name: "Scrollable horizontal" })
    expect(listRef.current).toBe(scrollableList)
    expect(scrollableList).toHaveAttribute("data-slot", "tabs-list")
    expect(scrollableList).toHaveClass("overflow-visible", "w-max", "max-w-none", "flex-nowrap", "custom-list")

    const scrollWrapper = scrollableList.parentElement!
    expect(scrollWrapper).toHaveAttribute("data-slot", "tabs-list-scroll")
    expect(scrollWrapper).toHaveClass(
      "max-w-full",
      "overflow-x-auto",
      "overscroll-x-contain",
      "scroll-fade-x",
      "scroll-fade-4",
      "scrollbar-none",
      "py-2",
      "-my-2",
      "shrink-0",
    )

    const verticalList = screen.getByRole("tablist", { name: "Vertical tabs" })
    expect(verticalList).toHaveAttribute("data-orientation", "vertical")
    expect(verticalList.parentElement).not.toHaveAttribute("data-slot", "tabs-list-scroll")
    expect(verticalList).not.toHaveClass("w-max")
  })

  it("reveals clipped active horizontal tabs on both right and left edges via ResizeObserver", () => {
    const callbacks: Array<(entries?: ResizeObserverEntry[]) => void> = []
    const OriginalRO = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push((entries = []) => cb(entries, this as unknown as ResizeObserver))
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
    try {
      const view = render(
        <Tabs defaultValue="startup">
          <TabsList scrollable aria-label="Overflow tabs">
            <TabsTrigger value="storage">Storage</TabsTrigger>
            <TabsTrigger value="startup">Startup</TabsTrigger>
          </TabsList>
        </Tabs>,
      )
      const scroller = view.container.querySelector<HTMLDivElement>('[data-slot="tabs-list-scroll"]')!
      const listEl = scroller.firstElementChild as HTMLElement
      const active = scroller.querySelector<HTMLElement>('[data-slot="tabs-trigger"][data-active]')!
      Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 400 })
      Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 200 })
      scroller.scrollLeft = 0
      scroller.getBoundingClientRect = () =>
        ({ left: 0, right: 200, top: 0, bottom: 32, width: 200, height: 32 } as DOMRect)
      active.getBoundingClientRect = () =>
        ({ left: 260, right: 340, top: 0, bottom: 32, width: 80, height: 32 } as DOMRect)

      // Non-overflowing ResizeObserver entries short-circuit before DOM scroll measurements.
      for (const cb of callbacks) {
        cb([
          { target: scroller, contentRect: { width: 200 } } as unknown as ResizeObserverEntry,
          { target: listEl, contentRect: { width: 160 } } as unknown as ResizeObserverEntry,
        ])
      }
      expect(scroller.scrollLeft).toBe(0)

      // Overflowing ResizeObserver entries scroll the clipped active tab into view.
      for (const cb of callbacks) {
        cb([
          { target: scroller, contentRect: { width: 200 } } as unknown as ResizeObserverEntry,
          { target: listEl, contentRect: { width: 400 } } as unknown as ResizeObserverEntry,
        ])
      }
      expect(scroller.scrollLeft).toBe(164)

      scroller.scrollLeft = 180
      active.getBoundingClientRect = () =>
        ({ left: -20, right: 60, top: 0, bottom: 32, width: 80, height: 32 } as DOMRect)
      for (const cb of callbacks) cb()
      expect(scroller.scrollLeft).toBe(136)
      view.unmount()
    } finally {
      globalThis.ResizeObserver = OriginalRO
    }
  })
})

describe("StepNumber", () => {
  it("renders active, done (number or check), pending, and spinning states with data-slot='step-number'", () => {
    const view = render(
      <div>
        <StepNumber step={1} state="active" spinning />
        <StepNumber step={2} state="done" />
        <StepNumber step={3} state="done" showCheckWhenDone />
        <StepNumber step={4} state="pending" />
      </div>,
    )

    const markers = Array.from(view.container.querySelectorAll('[data-slot="step-number"]'))
    expect(markers).toHaveLength(4)
    expect(markers[0]).toHaveAttribute("data-state", "active")
    expect(markers[0]).toHaveTextContent("1")
    expect(markers[0]!.querySelector(".animate-spin")).not.toBeNull()

    expect(markers[1]).toHaveAttribute("data-state", "done")
    expect(markers[1]).toHaveTextContent("2")

    expect(markers[2]).toHaveAttribute("data-state", "done")
    expect(markers[2]).not.toHaveTextContent("3")
    expect(markers[2]!.querySelector("svg")).not.toBeNull()

    expect(markers[3]).toHaveAttribute("data-state", "pending")
    expect(markers[3]).toHaveTextContent("4")
  })

  it("survives browser-translation <font> wrapping when spinning toggles false -> true -> false", () => {
    const view = render(<StepNumber step={2} state="active" spinning={false} />)
    const marker = view.container.querySelector('[data-slot="step-number"]')!

    const walker = document.createTreeWalker(marker, NodeFilter.SHOW_TEXT)
    const textNode = walker.nextNode()
    expect(textNode?.textContent).toBe("2")

    // Simulate Chrome/Edge page translation wrapping the text node in nested <font> tags.
    const outerFont = document.createElementNS("http://www.w3.org/1999/xhtml", "font")
    const innerFont = document.createElementNS("http://www.w3.org/1999/xhtml", "font")
    textNode!.parentNode!.replaceChild(outerFont, textNode!)
    outerFont.appendChild(innerFont)
    innerFont.appendChild(textNode!)

    expect(() => {
      view.rerender(<StepNumber step={2} state="active" spinning />)
    }).not.toThrow()
    expect(marker).toHaveAttribute("translate", "no")
    expect(marker.querySelector('span[translate="no"]')).toHaveTextContent("2")
    expect(marker.querySelector(".animate-spin")).not.toBeNull()
    expect(marker).toHaveTextContent("2")

    expect(() => {
      view.rerender(<StepNumber step={2} state="active" spinning={false} />)
    }).not.toThrow()
    expect(marker.querySelector(".animate-spin")).toBeNull()
    expect(marker).toHaveTextContent("2")
  })
})
