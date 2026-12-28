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
    expect(defaultList).toHaveClass("group-data-horizontal/tabs:h-8", "overflow-visible")
    expect(defaultList).not.toHaveClass("overflow-x-auto", "overflow-y-hidden")

    expect(smallList).toHaveAttribute("data-size", "sm")
    expect(smallList).toHaveClass("group-data-horizontal/tabs:h-7", "overflow-visible")

    expect(alphaTab).toHaveClass("alook-tab-touch")
    expect(alphaTab).toHaveAttribute("data-orientation", "horizontal")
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
