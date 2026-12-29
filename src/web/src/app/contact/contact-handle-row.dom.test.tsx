import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  copyTextToClipboard: vi.fn(),
  trackContactHandleCopied: vi.fn(),
}))

vi.mock("@/lib/clipboard", () => ({
  copyTextToClipboard: (...args: unknown[]) => mocks.copyTextToClipboard(...args),
}))
vi.mock("@/lib/analytics", () => ({
  trackContactHandleCopied: (...args: unknown[]) => mocks.trackContactHandleCopied(...args),
}))
vi.mock("./contact.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}))

import { ContactHandleRow } from "./contact-handle-row"

describe("ContactHandleRow", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mocks.copyTextToClipboard.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("copies the Alook handle, shows transient copied feedback, tracks telemetry, and resets after 1800ms", async () => {
    render(<ContactHandleRow label="Alook" handle="gus#1813" />)

    const button = screen.getByRole("button", { name: "Copy Alook handle gus#1813" })
    expect(button).not.toHaveAttribute("data-copied")
    expect(button.querySelector(".lucide-copy")).not.toBeNull()
    expect(button.querySelector(".lucide-check")).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent("")

    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
    })

    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith("gus#1813")
    expect(mocks.trackContactHandleCopied).toHaveBeenCalledWith("alook_handle")
    expect(button).toHaveAttribute("data-copied", "true")
    expect(button).toHaveAccessibleName("Copied Alook handle gus#1813")
    expect(button.querySelector(".lucide-check")).not.toBeNull()
    expect(button.querySelector(".lucide-copy")).toBeNull()
    expect(screen.getByText("Copied")).toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("Copied Alook handle gus#1813")

    act(() => {
      vi.advanceTimersByTime(1800)
    })

    expect(button).not.toHaveAttribute("data-copied")
    expect(button).toHaveAccessibleName("Copy Alook handle gus#1813")
    expect(button.querySelector(".lucide-copy")).not.toBeNull()
    expect(screen.queryByText("Copied")).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent("")
  })

  it("does not show copied feedback or fire telemetry when clipboard write fails", async () => {
    mocks.copyTextToClipboard.mockRejectedValueOnce(new Error("Clipboard denied"))
    render(<ContactHandleRow label="Alook" handle="gus#1813" />)

    const button = screen.getByRole("button", { name: "Copy Alook handle gus#1813" })
    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
    })

    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith("gus#1813")
    expect(mocks.trackContactHandleCopied).not.toHaveBeenCalled()
    expect(button).not.toHaveAttribute("data-copied")
    expect(button).toHaveAccessibleName("Copy Alook handle gus#1813")
    expect(button.querySelector(".lucide-copy")).not.toBeNull()
    expect(screen.queryByText("Copied")).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent("")
  })
})
