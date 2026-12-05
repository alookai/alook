import { describe, expect, it } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { Button } from "./button"

describe("Button", () => {
  it("keeps compact visual heights and adds invisible max-sm ::after touch targets per size", () => {
    render(
      <div>
        <Button size="xs">Extra small</Button>
        <Button size="sm">Small</Button>
        <Button>Default</Button>
        <Button size="lg">Large</Button>
        <Button size="icon-xs" aria-label="Icon xs" />
        <Button size="icon-sm" aria-label="Icon sm" />
        <Button size="icon" aria-label="Icon default" />
        <Button size="icon-lg" aria-label="Icon lg" />
      </div>,
    )

    const cases = [
      { name: "Extra small", visual: "h-6", y: "max-sm:after:-inset-y-2.5", x: "max-sm:after:inset-x-0", icon: false },
      { name: "Small", visual: "h-7", y: "max-sm:after:-inset-y-2", x: "max-sm:after:inset-x-0", icon: false },
      { name: "Default", visual: "h-8", y: "max-sm:after:-inset-y-1.5", x: "max-sm:after:inset-x-0", icon: false },
      { name: "Large", visual: "h-9", y: "max-sm:after:-inset-y-1", x: "max-sm:after:inset-x-0", icon: false },
      { name: "Icon xs", visual: "size-6", y: "max-sm:after:-inset-y-2.5", x: "max-sm:after:-inset-x-1", icon: true },
      { name: "Icon sm", visual: "size-7", y: "max-sm:after:-inset-y-2", x: "max-sm:after:-inset-x-1", icon: true },
      { name: "Icon default", visual: "size-8", y: "max-sm:after:-inset-y-1.5", x: "max-sm:after:-inset-x-1", icon: true },
      { name: "Icon lg", visual: "size-9", y: "max-sm:after:-inset-y-1", x: "max-sm:after:-inset-x-1", icon: true },
    ] as const

    for (const item of cases) {
      const button = screen.getByRole("button", { name: item.name })
      expect(button).toHaveClass(
        "relative",
        "max-sm:after:absolute",
        "max-sm:after:content-['']",
        item.visual,
        item.y,
        item.x,
      )
      if (item.icon) {
        expect(button).toHaveClass("in-data-[slot=button-group]:max-sm:after:inset-x-0")
      }
    }
  })

  it("lets explicit absolute and fixed positioning override relative without dropping touch targets", () => {
    render(
      <div>
        <Button className="absolute top-2 right-2">Floating</Button>
        <Button className="fixed bottom-4 right-4">Pinned</Button>
      </div>,
    )

    const floating = screen.getByRole("button", { name: "Floating" })
    expect(floating).toHaveClass("absolute", "max-sm:after:absolute", "max-sm:after:-inset-y-1.5")
    expect(floating).not.toHaveClass("relative")

    const pinned = screen.getByRole("button", { name: "Pinned" })
    expect(pinned).toHaveClass("fixed", "max-sm:after:absolute", "max-sm:after:-inset-y-1.5")
    expect(pinned).not.toHaveClass("relative")
  })
})
