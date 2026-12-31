import { common_time_now } from "#paraglide/messages/common_time_now"
import { community_onboarding_agent_memory_body } from "#paraglide/messages/community_onboarding_agent_memory_body"
import { community_onboarding_machine_connect_body } from "#paraglide/messages/community_onboarding_machine_connect_body"
import { community_onboarding_privacy_hide_body } from "#paraglide/messages/community_onboarding_privacy_hide_body"
import { community_settings_bot_privacy_hide_label } from "#paraglide/messages/community_settings_bot_privacy_hide_label"
import { setLocale } from "#paraglide/runtime"
import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { AgentHelpGallery, AGENT_HELP_SLIDES } from "./agent-help-gallery"
import { BotPrivacyHelpGallery, BOT_PRIVACY_HELP_SLIDES } from "./bot-privacy-help-gallery"
import { CreateTile } from "./create-tile"
import { MachineHelpGallery, MACHINE_HELP_SLIDES } from "./machine-help-gallery"

const hoverMock = vi.hoisted(() => ({ capable: true }))
const dialogMock = vi.hoisted(() => ({ onOpenChange: null as ((open: boolean) => void) | null }))

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => hoverMock.capable,
}))

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: React.PropsWithChildren<{ open: boolean; onOpenChange: (open: boolean) => void }>) => {
    dialogMock.onOpenChange = onOpenChange
    return open ? React.createElement("div", { "data-mock-dialog": "open" }, children) : null
  },
  DialogContent: ({
    children,
    showCloseButton: _s,
    ...props
  }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("div", { role: "dialog", ...props }, children),
  DialogTitle: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("h2", props, children),
  DialogDescription: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("p", props, children),
  DialogClose: ({
    render: renderEl,
    children,
  }: React.PropsWithChildren<{ render?: React.ReactElement }>) =>
    React.isValidElement(renderEl)
      ? React.cloneElement(
          renderEl as React.ReactElement<Record<string, unknown>>,
          { onClick: () => dialogMock.onOpenChange?.(false) },
          children,
        )
      : React.createElement(
          "button",
          { type: "button", onClick: () => dialogMock.onOpenChange?.(false) },
          children,
        ),
}))

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: React.PropsWithChildren) => React.createElement(React.Fragment, {}, children),
  TooltipTrigger: ({
    render: renderEl,
    onClick,
    children,
  }: React.PropsWithChildren<{ render?: React.ReactElement; onClick?: () => void }>) =>
    React.isValidElement(renderEl)
      ? React.cloneElement(
          renderEl as React.ReactElement<Record<string, unknown>>,
          onClick ? { onClick } : {},
          children,
        )
      : React.createElement("span", { onClick }, children),
  TooltipContent: ({ children }: React.PropsWithChildren) =>
    React.createElement("span", { "data-tooltip": "" }, children),
}))

describe("Concept help galleries", () => {
  beforeEach(() => {
    hoverMock.capable = true
    dialogMock.onOpenChange = null
  })

  it("steps through all 4 MachineHelpGallery slides, handles clamped dialog keyboard nav, closes via Close/Done, and resets on reopen", () => {
    const onOpenChange = vi.fn()
    const view = render(<MachineHelpGallery open onOpenChange={onOpenChange} />)

    const dialog = view.getByRole("dialog")
    expect(view.getByText("How machines work")).toBeInTheDocument()
    expect(view.getByText("Connect to Alook")).toBeInTheDocument()
    expect(view.getByText("1/4")).toBeInTheDocument()
    expect(view.getByRole("button", { name: "Previous" })).toBeDisabled()

    // ArrowLeft on first slide clamps at slide 0 (no wrap)
    fireEvent.keyDown(dialog, { key: "ArrowLeft" })
    expect(view.getByText("Connect to Alook")).toBeInTheDocument()
    expect(view.getByText("1/4")).toBeInTheDocument()

    // Step forward through every slide with Next
    for (let i = 1; i < MACHINE_HELP_SLIDES.length; i++) {
      fireEvent.click(view.getByRole("button", { name: "Next" }))
      expect(view.getByText(MACHINE_HELP_SLIDES[i]!.title)).toBeInTheDocument()
      expect(view.getByText(`${i + 1}/4`)).toBeInTheDocument()
    }

    // ArrowRight on last slide clamps at last slide (no wrap)
    fireEvent.keyDown(dialog, { key: "ArrowRight" })
    expect(view.getByText(MACHINE_HELP_SLIDES[3]!.title)).toBeInTheDocument()
    expect(view.getByText("4/4")).toBeInTheDocument()

    // Last slide exposes Done button and closes dialog
    fireEvent.click(view.getByRole("button", { name: "Done" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Keyboard ArrowLeft & ArrowRight on dialog root step cleanly
    fireEvent.keyDown(dialog, { key: "ArrowLeft" })
    expect(view.getByText(MACHINE_HELP_SLIDES[2]!.title)).toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: "ArrowRight" })
    expect(view.getByText(MACHINE_HELP_SLIDES[3]!.title)).toBeInTheDocument()

    // Arrow keys inside text inputs are ignored; Previous button steps backward
    const input = document.createElement("input")
    dialog.appendChild(input)
    fireEvent.keyDown(input, { key: "ArrowLeft" })
    expect(view.getByText(MACHINE_HELP_SLIDES[3]!.title)).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Previous" }))
    expect(view.getByText(MACHINE_HELP_SLIDES[2]!.title)).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Next" }))
    expect(view.getByText(MACHINE_HELP_SLIDES[3]!.title)).toBeInTheDocument()
    input.remove()

    // Pagination buttons use group + aria-current="step"
    expect(view.getByRole("group", { name: "Slides" })).toBeInTheDocument()
    const dot = view.getByRole("button", { name: "Go to Private by default" })
    fireEvent.click(dot)
    expect(view.getByText("Private by default")).toBeInTheDocument()
    expect(dot).toHaveAttribute("aria-current", "step")

    // Close button invokes onOpenChange(false)
    onOpenChange.mockClear()
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)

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
      fireEvent.click(view.getByRole("button", { name: `Go to ${slide.title}` }))
      expect(view.getByText(slide.title)).toBeInTheDocument()
      expect(view.getByText(slide.body)).toBeInTheDocument()
      expect(view.container.querySelector("svg[data-ot-svg]")).not.toBeNull()
    }
    expect(view.container.textContent).not.toContain("Fresh start")
    expect(view.container.textContent).not.toContain("nap")

    // Touch-mode Close button (without Tooltip wrapper) also closes dialog
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    view.unmount()
  })

  it("renders all 3 BotPrivacyHelpGallery slides (Hide my bots, Private channels, Read-only bots)", () => {
    const onOpenChange = vi.fn()
    const view = render(<BotPrivacyHelpGallery open onOpenChange={onOpenChange} />)

    expect(view.getByText("How bot privacy works")).toBeInTheDocument()
    expect(BOT_PRIVACY_HELP_SLIDES).toHaveLength(3)
    for (const slide of BOT_PRIVACY_HELP_SLIDES) {
      fireEvent.click(view.getByRole("button", { name: `Go to ${slide.title}` }))
      expect(view.getByRole("heading", { name: slide.title, level: 3 })).toBeInTheDocument()
      expect(view.getByText(slide.body)).toBeInTheDocument()
      expect(view.container.querySelector("svg[data-ot-svg]")).not.toBeNull()
    }
    fireEvent.click(view.getByRole("button", { name: "Done" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    view.unmount()
  })

  it("renders CreateTile with accessible SVG role and unique defs prefix", () => {
    const view = render(<CreateTile idPrefix="test-create" />)
    const svg = view.container.querySelector("svg[data-ot-svg]")
    expect(svg).toHaveAttribute("role", "img")
    expect(view.container.querySelector("#test-create-face-b")).not.toBeNull()
    view.unmount()
  })

  it("evaluates all 3 help galleries and CreateTile dynamically across locale switches", () => {
    try {
      setLocale("zh-CN")
      expect(BOT_PRIVACY_HELP_SLIDES[0]!.title).toBe(community_settings_bot_privacy_hide_label())
      expect(BOT_PRIVACY_HELP_SLIDES[0]!.body).toBe(community_onboarding_privacy_hide_body())
      expect(AGENT_HELP_SLIDES[0]!.body).toBe(community_onboarding_agent_memory_body())
      expect(MACHINE_HELP_SLIDES[0]!.body).toBe(community_onboarding_machine_connect_body())
      const tile = render(<CreateTile idPrefix="test-create-zh" />)
      expect(tile.container.textContent).toContain(common_time_now())
      tile.unmount()
    } finally {
      setLocale("en")
    }
  })
})
