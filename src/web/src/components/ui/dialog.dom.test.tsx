import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Button } from "./button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./dialog"
import { Popover, PopoverContent, PopoverTrigger } from "./popover"

afterEach(() => {
  cleanup()
})

describe("DialogContent fullBleed surface", () => {
  it("preserves default DialogContent DOM without dialog-surface or bleed-dialog anchor", () => {
    render(
      <Dialog open onOpenChange={vi.fn()}>
        <DialogContent data-testid="default-dialog">
          <DialogHeader>
            <DialogTitle>Edit channel</DialogTitle>
            <DialogDescription>Default padded dialog.</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>,
    )

    const content = screen.getByTestId("default-dialog")
    expect(content).not.toHaveAttribute("data-alook")
    expect(content.querySelector('[data-slot="dialog-surface"]')).toBeNull()
    expect(content.querySelector('[data-slot="dialog-close"]')).not.toBeNull()
  })

  it("wraps children in [data-slot=dialog-surface] and keeps close button as a direct sibling", () => {
    const onOpenChange = vi.fn()
    render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent fullBleed data-testid="bleed-dialog">
          <div data-testid="hero-band">Hero artwork</div>
          <div className="px-6 pt-5 pb-6">
            <DialogHeader>
              <DialogTitle>New workspace themes</DialogTitle>
              <DialogDescription>Full-bleed organic sticker modal.</DialogDescription>
            </DialogHeader>
            <Popover>
              <PopoverTrigger render={<Button type="button" variant="outline" size="sm" />}>
                Details
              </PopoverTrigger>
              <PopoverContent data-testid="bleed-popover">
                Portaled details stay unclipped.
              </PopoverContent>
            </Popover>
          </div>
        </DialogContent>
      </Dialog>,
    )

    const content = screen.getByTestId("bleed-dialog")
    expect(content).toHaveAttribute("data-alook", "bleed-dialog")

    const surface = content.querySelector('[data-slot="dialog-surface"]')
    expect(surface).not.toBeNull()
    expect(surface).toHaveClass("alook-rounded-inherit", "overflow-hidden")
    expect(surface?.contains(screen.getByTestId("hero-band"))).toBe(true)

    const closeBtn = content.querySelector('[data-slot="dialog-close"]')
    expect(closeBtn).not.toBeNull()
    expect(closeBtn?.parentElement).toBe(content)
    expect(surface?.contains(closeBtn)).toBe(false)
    expect(closeBtn).toHaveClass("z-10")

    fireEvent.click(screen.getByRole("button", { name: "Details" }))
    const popover = screen.getByTestId("bleed-popover")
    expect(popover).toBeInTheDocument()
    expect(surface?.contains(popover)).toBe(false)

    fireEvent.click(closeBtn!)
    expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything())
  })
})
