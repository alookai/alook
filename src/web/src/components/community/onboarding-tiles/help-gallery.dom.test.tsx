import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { AgentHelpGallery, AGENT_HELP_SLIDES } from "./agent-help-gallery"
import { CreateTile } from "./create-tile"
import { MachineHelpGallery, MACHINE_HELP_SLIDES } from "./machine-help-gallery"
import { WorkbenchHelpGallery, WORKBENCH_HELP_SLIDES } from "./workbench-help-gallery"

const hoverMock = vi.hoisted(() => ({ capable: true }))

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => hoverMock.capable,
}))

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: React.PropsWithChildren<{ open: boolean; onOpenChange: (open: boolean) => void }>) =>
    open ? React.createElement("div", { "data-mock-dialog": "open" }, children) : null,
  DialogContent: ({ children, showCloseButton: _s, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("div", { role: "dialog", ...props }, children),
  DialogTitle: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("h2", props, children),
  DialogDescription: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("p", props, children),
  DialogClose: ({ render: renderEl, children }: React.PropsWithChildren<{ render?: React.ReactElement }>) =>
    React.isValidElement(renderEl)
      ? React.cloneElement(renderEl as React.ReactElement<Record<string, unknown>>, {}, children)
      : React.createElement("button", { type: "button" }, children),
}))

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: React.PropsWithChildren) => React.createElement(React.Fragment, {}, children),
  TooltipTrigger: ({ render: renderEl, children }: React.PropsWithChildren<{ render?: React.ReactElement }>) =>
    React.isValidElement(renderEl)
      ? React.cloneElement(renderEl as React.ReactElement<Record<string, unknown>>, {}, children)
      : React.createElement("span", {}, children),
  TooltipContent: ({ children }: React.PropsWithChildren) => React.createElement("span", { "data-tooltip": "" }, children),
}))

describe("Concept help galleries", () => {
  beforeEach(() => {
    hoverMock.capable = true
  })

  it("steps through all 4 MachineHelpGallery slides, supports keyboard nav, and resets on reopen", () => {
    const onOpenChange = vi.fn()
    const view = render(<MachineHelpGallery open onOpenChange={onOpenChange} />)

    expect(view.getByText("How machines work")).toBeInTheDocument()
    expect(view.getByText("Connect to Alook")).toBeInTheDocument()
    expect(view.getByText("1/4")).toBeInTheDocument()
    expect(view.getByRole("button", { name: "Previous" })).toBeDisabled()

    // Step forward through every slide with Next
    for (let i = 1; i < MACHINE_HELP_SLIDES.length; i++) {
      fireEvent.click(view.getByRole("button", { name: "Next" }))
      expect(view.getByText(MACHINE_HELP_SLIDES[i]!.title)).toBeInTheDocument()
      expect(view.getByText(`${i + 1}/4`)).toBeInTheDocument()
    }

    // Last slide exposes Done button and closes dialog
    fireEvent.click(view.getByRole("button", { name: "Done" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Keyboard ArrowLeft & ArrowRight step cleanly
    const body = view.container.querySelector('[data-slot="help-gallery-body"]') as HTMLElement
    fireEvent.keyDown(body, { key: "ArrowLeft" })
    expect(view.getByText(MACHINE_HELP_SLIDES[2]!.title)).toBeInTheDocument()
    fireEvent.keyDown(body, { key: "ArrowRight" })
    expect(view.getByText(MACHINE_HELP_SLIDES[3]!.title)).toBeInTheDocument()

    // Pagination tab dot jumps directly
    fireEvent.click(view.getByRole("tab", { name: "Go to Private by default" }))
    expect(view.getByText("Private by default")).toBeInTheDocument()
    expect(view.getByRole("tab", { name: "Go to Private by default" })).toHaveAttribute("aria-selected", "true")

    // Close and reopen resets to slide 0
    view.rerender(<MachineHelpGallery open={false} onOpenChange={onOpenChange} />)
    view.rerender(<MachineHelpGallery open onOpenChange={onOpenChange} />)
    expect(view.getByText("Connect to Alook")).toBeInTheDocument()
    expect(view.getByText("1/4")).toBeInTheDocument()
    view.unmount()
  })

  it("renders all 5 updated AgentHelpGallery slides without retired Fresh start copy", () => {
    hoverMock.capable = false
    const onOpenChange = vi.fn()
    const view = render(<AgentHelpGallery open onOpenChange={onOpenChange} />)

    expect(view.getByText("How your bots work")).toBeInTheDocument()
    for (const slide of AGENT_HELP_SLIDES) {
      fireEvent.click(view.getByRole("tab", { name: `Go to ${slide.title}` }))
      expect(view.getByText(slide.title)).toBeInTheDocument()
      expect(view.getByText(slide.body)).toBeInTheDocument()
      expect(view.container.querySelector("svg[data-ot-svg]")).not.toBeNull()
    }
    expect(view.container.textContent).not.toContain("Fresh start")
    expect(view.container.textContent).not.toContain("nap")
    view.unmount()
  })

  it("renders all 3 WorkbenchHelpGallery slides and ignores arrow keys inside text inputs", () => {
    const onOpenChange = vi.fn()
    const view = render(<WorkbenchHelpGallery open onOpenChange={onOpenChange} />)

    expect(view.getByText("How Workbench works")).toBeInTheDocument()
    const live = view.container.querySelector('[aria-live="polite"]')
    expect(live).not.toBeNull()

    for (const slide of WORKBENCH_HELP_SLIDES) {
      fireEvent.click(view.getByRole("tab", { name: `Go to ${slide.title}` }))
      expect(view.getByText(slide.title)).toBeInTheDocument()
      expect(view.container.querySelector("svg[data-ot-svg]")).not.toBeNull()
    }

    const input = document.createElement("input")
    const body = view.container.querySelector('[data-slot="help-gallery-body"]') as HTMLElement
    body.appendChild(input)
    fireEvent.keyDown(input, { key: "ArrowLeft" })
    expect(view.getByText(WORKBENCH_HELP_SLIDES[2]!.title)).toBeInTheDocument()

    // Previous button steps backward
    fireEvent.click(view.getByRole("button", { name: "Previous" }))
    expect(view.getByText(WORKBENCH_HELP_SLIDES[1]!.title)).toBeInTheDocument()
    view.unmount()
  })

  it("renders CreateTile with accessible SVG role and unique defs prefix", () => {
    const view = render(<CreateTile idPrefix="test-create" />)
    const svg = view.container.querySelector("svg[data-ot-svg]")
    expect(svg).toHaveAttribute("role", "img")
    expect(view.container.querySelector("#test-create-face-b")).not.toBeNull()
    view.unmount()
  })
})
