import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { DmHero } from "./dm-hero"

describe("DmHero", () => {
  it("keeps the outer avatar button hit-box stationary while lifting only the inner wrapper on hover", () => {
    const onOpenProfile = vi.fn()
    render(
      <DmHero
        dm={{ name: "Alice", avatar: "A", userId: "u1", discriminator: "0001" }}
        onOpenProfile={onOpenProfile}
      />,
    )

    const button = screen.getByRole("button", { name: "Open Alice's profile" })
    expect(button.className).toContain("group")
    expect(button.className).not.toMatch(/hover:-?translate-/)
    expect(button.className).not.toMatch(/active:scale-/)

    const inner = button.firstElementChild as HTMLElement | null
    expect(inner?.tagName).toBe("SPAN")
    expect(inner?.className).toContain("group-enabled:group-hover:-translate-y-px")
    expect(inner?.className).toContain("group-enabled:group-active:scale-95")

    fireEvent.click(button)
    expect(onOpenProfile).toHaveBeenCalledOnce()
  })

  it("disables the avatar button when onOpenProfile is omitted", () => {
    render(<DmHero dm={{ name: "Bob", avatar: "B", userId: "u2" }} />)
    expect(screen.getByRole("button", { name: "Open Bob's profile" })).toBeDisabled()
  })
})
