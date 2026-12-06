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

    const textCases = [
      { name: "Extra small", visual: "h-6", y: "max-sm:after:-inset-y-2.5" },
      { name: "Small", visual: "h-7", y: "max-sm:after:-inset-y-2" },
      { name: "Default", visual: "h-8", y: "max-sm:after:-inset-y-1.5" },
      { name: "Large", visual: "h-9", y: "max-sm:after:-inset-y-1" },
    ] as const

    for (const item of textCases) {
      const button = screen.getByRole("button", { name: item.name })
      expect(button).toHaveClass(
        "relative",
        "max-sm:after:absolute",
        "max-sm:after:inset-x-0",
        "max-sm:after:content-['']",
        item.visual,
        item.y,
      )
      expect(button.className).not.toContain("after:-inset-x-")
    }

    const iconCases = [
      { name: "Icon xs", visual: "size-6", inset: "max-sm:after:-inset-2.5" },
      { name: "Icon sm", visual: "size-7", inset: "max-sm:after:-inset-2" },
      { name: "Icon default", visual: "size-8", inset: "max-sm:after:-inset-1.5" },
      { name: "Icon lg", visual: "size-9", inset: "max-sm:after:-inset-1" },
    ] as const

    for (const item of iconCases) {
      const button = screen.getByRole("button", { name: item.name })
      expect(button).toHaveClass(
        "relative",
        "max-sm:after:absolute",
        "max-sm:after:content-['']",
        item.visual,
        item.inset,
      )
      expect(button).not.toHaveClass("max-sm:after:inset-x-0")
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
