import { fireEvent, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as lifecycle from "@/lib/business-schema-lifecycle"
import GlobalError from "./global-error"

describe("GlobalError", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.history.replaceState(null, "", "/")
    delete (window as Window & { __TAURI__?: unknown }).__TAURI__
  })

  it("renders alert fallback with reset action, reload action, and home link", () => {
    const reset = vi.fn()
    const reloadLatest = vi.spyOn(lifecycle, "reloadForLatestDocument").mockResolvedValue(true)
    const { getByRole } = render(<GlobalError error={new Error("boom")} reset={reset} />)

    expect(getByRole("alert")).toBeInTheDocument()
    expect(getByRole("alert")).toHaveTextContent(
      "Alook ran into a problem loading this page. Try again or go back home.",
    )
    fireEvent.click(getByRole("button", { name: "Try again" }))
    expect(reset).toHaveBeenCalledOnce()
    fireEvent.click(getByRole("button", { name: "Reload" }))
    expect(reloadLatest).toHaveBeenCalledOnce()
    expect(getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/")
  })

  it("falls back to window.location.reload if reloadForLatestDocument throws", () => {
    const reloadSpy = vi.fn()
    const originalLocation = window.location
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, pathname: "/c/me", reload: reloadSpy },
    })
    vi.spyOn(lifecycle, "reloadForLatestDocument").mockImplementation(() => {
      throw new Error("lifecycle broken")
    })
    try {
      const { getByRole } = render(<GlobalError error={new Error("boom")} reset={vi.fn()} />)
      fireEvent.click(getByRole("button", { name: "Reload" }))
      expect(reloadSpy).toHaveBeenCalledOnce()
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: originalLocation })
    }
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
