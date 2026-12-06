import { beforeAll, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { ConfirmDialog } from "./confirm-dialog"

beforeAll(() => {
  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
  }
})

describe("ConfirmDialog", () => {
  it("renders a standard dialog by default with optional error and status rows", () => {
    const onConfirm = vi.fn()
    const onOpenChange = vi.fn()

    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Delete access code?"
        description="Scripts using this code will lose access."
        confirmLabel="Delete code"
        confirmTestId="delete-code-confirm"
        error="Temporary failure"
        status="Offline"
        onConfirm={onConfirm}
      />,
    )

    expect(screen.getByRole("dialog")).toBeVisible()
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(screen.getByRole("alert")).toHaveTextContent("Temporary failure")
    expect(screen.getByRole("status")).toHaveTextContent("Offline")

    fireEvent.click(screen.getByTestId("delete-code-confirm"))
    expect(onConfirm).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("renders an alertdialog with mobile touch targets, loading spinner, and error banner when alert is true", () => {
    const onConfirm = vi.fn()

    const { rerender } = render(
      <ConfirmDialog
        alert
        open
        onOpenChange={vi.fn()}
        title="Remove Alli from #general?"
        description="This bot will leave the channel."
        confirmLabel="Leave channel"
        loadingLabel="Leaving…"
        confirmTestId="leave-confirm"
        actionClassName="min-h-11 sm:min-h-0"
        error="Request timed out"
        showLoadingSpinner
        onConfirm={onConfirm}
      />,
    )

    expect(screen.getByRole("alertdialog")).toBeVisible()
    expect(screen.getByRole("alert")).toHaveTextContent("Request timed out")
    const confirmButton = screen.getByTestId("leave-confirm")
    expect(confirmButton).toHaveClass("min-h-11", "sm:min-h-0")
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveClass("min-h-11", "sm:min-h-0")

    fireEvent.click(confirmButton)
    expect(onConfirm).toHaveBeenCalledTimes(1)

    rerender(
      <ConfirmDialog
        alert
        open
        onOpenChange={vi.fn()}
        title="Remove Alli from #general?"
        description="This bot will leave the channel."
        confirmLabel="Leave channel"
        loadingLabel="Leaving…"
        confirmTestId="leave-confirm"
        loading
        showLoadingSpinner
        onConfirm={onConfirm}
      />,
    )

    expect(screen.getByTestId("leave-confirm")).toBeDisabled()
    expect(screen.getByTestId("leave-confirm")).toHaveTextContent("Leaving…")
    expect(screen.getByTestId("leave-confirm").querySelector("svg")).not.toBeNull()
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled()
  })
})
