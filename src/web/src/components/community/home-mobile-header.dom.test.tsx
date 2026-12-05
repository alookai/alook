import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { HomeMobileHeader } from "./home-mobile-header"

describe("HomeMobileHeader", () => {
  it("renders nothing when neither onBack nor reserveBackSlot is provided", () => {
    const { container } = render(<HomeMobileHeader title="My Bots" />)
    expect(container.firstChild).toBeNull()
  })

  it("renders a shared h-12 px-4 mobile header with an icon-sm Back button", () => {
    const onBack = vi.fn()
    render(<HomeMobileHeader title="Privacy" onBack={onBack} titleTestId="mobile-title" />)

    const back = screen.getByRole("button", { name: "Back" })
    expect(back).toHaveAttribute("data-size", "icon-sm")
    expect(back).toHaveClass("size-7", "max-sm:after:-inset-y-2")
    expect(back.parentElement).toHaveClass("h-12", "px-4", "sm:hidden")
    expect(screen.getByTestId("mobile-title")).toHaveTextContent("Privacy")

    fireEvent.click(back)
    expect(onBack).toHaveBeenCalledOnce()
  })

  it("reserves a matching size-7 non-interactive placeholder while loading", () => {
    const { container } = render(<HomeMobileHeader title="Machines" reserveBackSlot />)

    const placeholder = container.querySelector('[data-slot="loading-back-placeholder"]')
    expect(placeholder).toHaveClass("size-7", "shrink-0", "rounded-md")
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull()
  })
})
