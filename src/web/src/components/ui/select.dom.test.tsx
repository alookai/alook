import { afterEach, describe, expect, it, vi } from "vitest"
import rawPopover from "./popover.tsx?raw"
import rawSelect from "./select.tsx?raw"
import rawTooltip from "./tooltip.tsx?raw"
import { act, createMatchMediaMock, fireEvent, render } from "@/test/react-dom-harness"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectTrigger,
  SelectValue,
} from "./select"

function mockHoverMedia(hoverCapable: boolean) {
  return vi.spyOn(window, "matchMedia").mockImplementation(
    createMatchMediaMock((query) => (query.includes("hover: hover") ? hoverCapable : false)),
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("Select scroll buttons", () => {
  it("anchors scroll arrows edge-to-edge so the rounded popup clips them cleanly", async () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    try {
      const view = render(
        <Select open value="a">
          <SelectTrigger aria-label="Example">
            <SelectValue />
          </SelectTrigger>
          <SelectContent portalContainer={host}>
            <SelectScrollUpButton keepMounted />
            <SelectItem value="a">Option A</SelectItem>
            <SelectScrollDownButton keepMounted />
          </SelectContent>
        </Select>,
      )
      await act(async () => {})
      const popup = host.querySelector('[data-slot="select-content"]')
      const itemsRoot = popup?.querySelector("[data-alook-menu-items]")
      const up = host.querySelector('[data-slot="select-scroll-up-button"]')
      const down = host.querySelector('[data-slot="select-scroll-down-button"]')
      expect(popup).toHaveAttribute("data-alook-popup-motion", "")
      expect(popup?.parentElement).toHaveClass("isolate", "z-70")
      expect(popup).not.toHaveClass("p-1", "p-2")
      expect(itemsRoot).not.toBeNull()
      expect(itemsRoot).toHaveClass("p-1")
      expect(itemsRoot?.querySelector(':scope > [data-slot="select-item"]')).not.toBeNull()
      expect(up).toHaveClass("inset-x-0", "top-0")
      expect(down).toHaveClass("inset-x-0", "bottom-0")
      view.unmount()
    } finally {
      host.remove()
    }
  })

  it("disables mousemove item highlighting by default on coarse pointers while honoring explicit overrides", async () => {
    mockHoverMedia(false)
    const host = document.createElement("div")
    document.body.appendChild(host)
    try {
      const view = render(
        <Select open value="a">
          <SelectTrigger aria-label="Example">
            <SelectValue />
          </SelectTrigger>
          <SelectContent portalContainer={host}>
            <SelectItem value="a">Option A</SelectItem>
            <SelectItem value="b">Option B</SelectItem>
          </SelectContent>
        </Select>,
      )
      await act(async () => {})
      const optionB = host.querySelectorAll<HTMLElement>('[data-slot="select-item"]')[1]!
      expect(optionB).toHaveClass("touch-manipulation", "pointer-coarse:cursor-pointer")
      fireEvent.mouseMove(optionB)
      expect(optionB.hasAttribute("data-highlighted")).toBe(false)

      view.rerender(
        <Select open value="a" highlightItemOnHover={true}>
          <SelectTrigger aria-label="Example">
            <SelectValue />
          </SelectTrigger>
          <SelectContent portalContainer={host}>
            <SelectItem value="a">Option A</SelectItem>
            <SelectItem value="b">Option B</SelectItem>
          </SelectContent>
        </Select>,
      )
      await act(async () => {})
      const optionBOverride = host.querySelectorAll<HTMLElement>('[data-slot="select-item"]')[1]!
      fireEvent.mouseMove(optionBOverride)
      expect(optionBOverride.hasAttribute("data-highlighted")).toBe(true)

      view.unmount()
    } finally {
      host.remove()
    }
  })

  it("layers the select positioner at z-70 (above z-60 popovers and below z-80 tooltips)", () => {
    expect(rawPopover).toContain("zIndex: 60")
    expect(rawSelect).toContain('className="isolate z-70"')
    expect(rawSelect).not.toContain('className="isolate z-50"')
    expect(rawTooltip).toContain('className="pointer-events-none isolate z-80"')
  })
})
