import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { CopyCommandBar } from "./copy-command-bar"

vi.mock("./security.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}))

describe("CopyCommandBar", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("copies the command to clipboard, announces copied state, and resets after timeout", async () => {
    vi.useFakeTimers()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    render(
      <CopyCommandBar
        command="npx @alook/app onboard"
        hint="opens http://localhost:15210"
      />,
    )

    expect(screen.getByText("npx @alook/app onboard")).toBeInTheDocument()
    expect(screen.getByText("opens http://localhost:15210")).toBeInTheDocument()

    const button = screen.getByRole("button", { name: "Copy npx @alook/app onboard" })
    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
    })

    expect(writeText).toHaveBeenCalledWith("npx @alook/app onboard")
    expect(button).toHaveTextContent("Copied")
    expect(button).toHaveAttribute("data-copied", "true")

    act(() => {
      vi.advanceTimersByTime(1900)
    })
    expect(button).toHaveTextContent("Copy")
    expect(button).not.toHaveAttribute("data-copied")
  })
})
