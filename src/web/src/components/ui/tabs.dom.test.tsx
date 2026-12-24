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
