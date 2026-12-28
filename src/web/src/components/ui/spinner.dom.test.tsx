import { describe, expect, it } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { Spinner } from "./spinner"

describe("Spinner", () => {
  it("renders decorative reduced-motion-safe spinner sizes by default", () => {
    const { container } = render(
      <div>
        <Spinner size="xs" />
        <Spinner size="sm" />
        <Spinner />
      </div>,
    )
    const icons = [...container.querySelectorAll('[data-slot="spinner"]')]
    expect(icons).toHaveLength(3)
    expect(icons[0]).toHaveClass("size-3", "animate-spin", "motion-reduce:animate-none")
    expect(icons[1]).toHaveClass("size-3.5", "animate-spin", "motion-reduce:animate-none")
    expect(icons[2]).toHaveClass("size-4", "animate-spin", "motion-reduce:animate-none")
    for (const icon of icons) {
      expect(icon).toHaveAttribute("aria-hidden", "true")
    }
  })

  it("wraps spinner in a role=status region when a label is provided", () => {
    render(<Spinner size="sm" label="Loading channels…" />)
    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("Loading channels…")
    expect(status.querySelector('[data-slot="spinner"]')).toHaveAttribute("aria-hidden", "true")
  })
})
