import { afterEach, describe, expect, it, vi } from "vitest"
import { Settings, X } from "@/components/icons/lucide"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { Button } from "./button"
import { Dialog, DialogContent, DialogTitle } from "./dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu"
import { IconButton } from "./icon-button"
import { resetHoverTooltipWarmupForTests } from "@/hooks/use-hover-tooltip-delay"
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
    resetHoverTooltipWarmupForTests()
    vi.useRealTimers()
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

  it("preserves button DOM identity without remounting when hover capability changes on touch devices", () => {
    let listener: (() => void) | null = null
    let matches = true
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        return query.includes("hover: hover") ? matches : false
      },
      media: query,
      onchange: null,
      addEventListener: (_event: string, cb: () => void) => {
        if (query.includes("hover: hover")) listener = cb
      },
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    render(
      <TooltipProvider delay={0}>
        <IconButton tooltip="Copy command">
          <Settings />
        </IconButton>
      </TooltipProvider>,
    )

    const initialButton = screen.getByRole("button", { name: "Copy command" })
    initialButton.setAttribute("data-preserved", "yes")

    matches = false
    act(() => {
      listener?.()
    })

    const afterToggleButton = screen.getByRole("button", { name: "Copy command" })
    expect(afterToggleButton).toBe(initialButton)
    expect(afterToggleButton).toHaveAttribute("data-preserved", "yes")
  })

  it("preserves button DOM identity when disabled toggles and registers zero window blur listeners at rest", () => {
    stubHoverCapable(true)
    const addWindowListener = vi.spyOn(window, "addEventListener")

    const view = render(
      <TooltipProvider delay={0}>
        <IconButton tooltip="Retry" disabled={false}>
          <Settings />
        </IconButton>
      </TooltipProvider>,
    )

    const blurListeners = addWindowListener.mock.calls.filter(([type]) => String(type) === "blur")
    expect(blurListeners).toHaveLength(0)

    const initialButton = screen.getByRole("button", { name: "Retry" })
    expect(initialButton).toBeEnabled()

    view.rerender(
      <TooltipProvider delay={0}>
        <IconButton tooltip="Retry" disabled={true}>
          <Settings />
        </IconButton>
      </TooltipProvider>,
    )

    const disabledButton = screen.getByRole("button", { name: "Retry" })
    expect(disabledButton).toBe(initialButton)
    expect(disabledButton).toBeDisabled()
  })

  it("preserves native disabled state while exposing the disabled tooltip explanation on hover/focus", async () => {
    stubHoverCapable(true)
    const onClick = vi.fn()

    render(
      <TooltipProvider delay={0}>
        <IconButton
          disabled
          tooltipWhenDisabled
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
      const tip = document.querySelector('[data-slot="tooltip-content"]')
      expect(tip).toHaveTextContent("More actions")
      expect(tip?.className).toContain("pointer-events-none")
      expect(tip?.parentElement?.className).toContain("z-80")
      expect(tip?.parentElement?.className).toContain("pointer-events-none")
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

  it("waits 350ms before opening hover tooltips and cancels when the pointer leaves early", () => {
    stubHoverCapable(true)
    vi.useFakeTimers()

    render(
      <TooltipProvider>
        <IconButton tooltip="Copy link">
          <Settings />
        </IconButton>
      </TooltipProvider>,
    )

    const button = screen.getByRole("button", { name: "Copy link" })

    // Quick sweep across button should not flash a tooltip.
    fireEvent.pointerEnter(button, { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull()
    fireEvent.pointerLeave(button)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull()

    // Deliberate hover opens after 350ms.
    fireEvent.pointerEnter(button, { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(350)
    })
    expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent("Copy link")
  })
})
