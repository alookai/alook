import { afterEach, describe, expect, it, vi } from "vitest"
import { Settings, X } from "@/components/icons/lucide"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { Button } from "./button"
import { Dialog, DialogContent, DialogTitle } from "./dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu"
import { IconButton } from "./icon-button"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip"

function stubHoverCapable(matches: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("hover: hover") ? matches : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
}

describe("IconButton", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("auto-derives aria-label from string tooltip, honors explicit aria-label, omits native title, and shows tooltip on hover-capable devices", async () => {
    stubHoverCapable(true)
    const onClick = vi.fn()

    render(
      <TooltipProvider delay={0}>
        <IconButton tooltip="Settings" onClick={onClick}>
          <Settings />
        </IconButton>
        <IconButton tooltip="Close" aria-label="Close settings panel">
          <X />
        </IconButton>
      </TooltipProvider>,
    )

    const settingsBtn = screen.getByRole("button", { name: "Settings" })
    expect(settingsBtn).not.toHaveAttribute("title")
    fireEvent.click(settingsBtn)
    expect(onClick).toHaveBeenCalledTimes(1)

    fireEvent.focus(settingsBtn)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent("Settings")
    })

    const closeBtn = screen.getByRole("button", { name: "Close settings panel" })
    expect(closeBtn).not.toHaveAttribute("title")
  })

  it("skips the Tooltip portal on touch / non-hover devices while keeping aria-label and click behavior", async () => {
    stubHoverCapable(false)
    const onClick = vi.fn()

    render(
      <TooltipProvider delay={0}>
        <IconButton tooltip="Settings" onClick={onClick}>
          <Settings />
        </IconButton>
      </TooltipProvider>,
    )

    const button = screen.getByRole("button", { name: "Settings" })
    expect(button).not.toHaveAttribute("title")
    fireEvent.focus(button)
    fireEvent.pointerMove(button, { pointerType: "mouse" })
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull()

    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("preserves native disabled state while exposing the disabled tooltip explanation on hover/focus", async () => {
    stubHoverCapable(true)
    const onClick = vi.fn()

    render(
      <TooltipProvider delay={0}>
        <IconButton
          disabled
          aria-label="Leave server"
          tooltip="The server owner cannot leave"
          onClick={onClick}
        >
          <X />
        </IconButton>
      </TooltipProvider>,
    )

    const button = screen.getByRole("button", { name: "Leave server" })
    expect(button).toBeDisabled()
    expect(button).not.toHaveAttribute("title")
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()

    const disabledTrigger = document.querySelector<HTMLElement>(
      '[data-slot="icon-button-disabled-trigger"]',
    )
    expect(disabledTrigger).not.toBeNull()
    fireEvent.focus(disabledTrigger!)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(
        "The server owner cannot leave",
      )
    })
  })

  it("supports composite Base UI triggers chaining DropdownMenuTrigger and TooltipTrigger without breaking menu open or tooltip", async () => {
    stubHoverCapable(true)
    const onAction = vi.fn()

    render(
      <TooltipProvider delay={0}>
        <DropdownMenu>
          <Tooltip>
            <DropdownMenuTrigger
              render={
                <TooltipTrigger
                  render={
                    <Button variant="ghost" size="icon-sm" aria-label="More actions">
                      <Settings />
                    </Button>
                  }
                />
              }
            />
            <TooltipContent>More actions</TooltipContent>
          </Tooltip>
          <DropdownMenuContent>
            <DropdownMenuItem onClick={onAction}>Edit item</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </TooltipProvider>,
    )

    const trigger = screen.getByRole("button", { name: "More actions" })
    fireEvent.focus(trigger)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(
        "More actions",
      )
    })

    fireEvent.click(trigger)
    await waitFor(() => {
      expect(screen.getByRole("menuitem", { name: "Edit item" })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit item" }))
    expect(onAction).toHaveBeenCalledTimes(1)
  })

  it("renders hover-gated Close tooltips on DialogContent close buttons", async () => {
    stubHoverCapable(true)

    render(
      <TooltipProvider delay={0}>
        <Dialog defaultOpen>
          <DialogContent>
            <DialogTitle>Dialog title</DialogTitle>
          </DialogContent>
        </Dialog>
      </TooltipProvider>,
    )

    const closeButton = screen.getByRole("button", { name: "Close" })
    fireEvent.focus(closeButton)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent("Close")
    })
  })
})
