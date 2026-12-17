import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { HomepageFaq } from "./homepage-faq"

const replaySpy = vi.fn()

vi.mock("./faq-connect-machine-replay", () => ({
  default: ({ active }: { active: boolean }) => {
    replaySpy(active)
    return (
      <figure data-testid="faq-connect-machine-replay" data-active={String(active)}>
        <a href="/tutorials">Full tutorials</a>
      </figure>
    )
  },
}))

describe("HomepageFaq lazy Connect a machine replay", () => {
  it("stays collapsed and unmounted initially, mounts lazily on open, and pauses on close", async () => {
    replaySpy.mockClear()
    render(<HomepageFaq />)

    const summary = screen.getByText("How do I get started with Alook?")
    expect(document.querySelector("[data-landing-scroll-anchor]")).toBeNull()
    const details = summary.closest("details") as HTMLDetailsElement
    expect(details).not.toBeNull()
    expect(details.open).toBe(false)
    expect(screen.queryByTestId("faq-connect-machine-replay")).toBeNull()
    expect(replaySpy).not.toHaveBeenCalled()

    await act(async () => {
      details.open = true
      fireEvent(details, new Event("toggle"))
    })

    await waitFor(() => {
      expect(screen.getByTestId("faq-connect-machine-replay")).toHaveAttribute("data-active", "true")
    })
    expect(screen.getByRole("link", { name: "Full tutorials" })).toHaveAttribute("href", "/tutorials")

    await act(async () => {
      details.open = false
      fireEvent(details, new Event("toggle"))
    })

    expect(screen.getByTestId("faq-connect-machine-replay")).toHaveAttribute("data-active", "false")
  })
})
