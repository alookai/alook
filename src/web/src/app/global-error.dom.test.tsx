import { fireEvent, render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import GlobalError from "./global-error"

describe("GlobalError", () => {
  it("renders alert fallback with reset action and home link", () => {
    const reset = vi.fn()
    const { getByRole } = render(<GlobalError error={new Error("boom")} reset={reset} />)

    expect(getByRole("alert")).toBeInTheDocument()
    fireEvent.click(getByRole("button", { name: "Try again" }))
    expect(reset).toHaveBeenCalledOnce()
    expect(getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/")
  })
})
