import { fireEvent, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import GlobalError from "./global-error"

describe("GlobalError", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/")
    delete (window as Window & { __TAURI__?: unknown }).__TAURI__
  })

  it("renders alert fallback with reset action and home link", () => {
    const reset = vi.fn()
    const { getByRole } = render(<GlobalError error={new Error("boom")} reset={reset} />)

    expect(getByRole("alert")).toBeInTheDocument()
    fireEvent.click(getByRole("button", { name: "Try again" }))
    expect(reset).toHaveBeenCalledOnce()
    expect(getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/")
  })

  it("links Go home to /c/me on community routes and inside native Tauri WebViews", () => {
    window.history.replaceState(null, "", "/c/channels/s1/c1")
    const communityView = render(<GlobalError error={new Error("boom")} reset={vi.fn()} />)
    expect(communityView.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/c/me")
    communityView.unmount()

    window.history.replaceState(null, "", "/")
    Object.defineProperty(window, "__TAURI__", { value: {}, configurable: true, writable: true })
    const nativeView = render(<GlobalError error={new Error("boom")} reset={vi.fn()} />)
    expect(nativeView.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/c/me")
  })
})
