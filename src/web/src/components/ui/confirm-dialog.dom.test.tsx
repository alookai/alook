import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_remove } from "#paraglide/messages/common_action_remove"
import { setLocale } from "#paraglide/runtime"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { installMatchMediaMock } from "@/test/react-dom-harness"
import { ConfirmDialog } from "./confirm-dialog"

beforeAll(() => {
  installMatchMediaMock(false)
})

describe("ConfirmDialog", () => {
  it("renders an alertdialog by default with optional error, status rows, and loading dismiss guard", () => {
    const onConfirm = vi.fn()
    const onOpenChange = vi.fn()

    const { rerender } = render(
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

    expect(screen.getByRole("alertdialog")).toBeVisible()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.getByRole("alert")).toHaveTextContent("Temporary failure")
    expect(screen.getByRole("status")).toHaveTextContent("Offline")

    fireEvent.click(screen.getByTestId("delete-code-confirm"))
    expect(onConfirm).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // While loading, Escape cancels dismissal cleanly instead of calling onOpenChange(false).
    onOpenChange.mockClear()
    rerender(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Delete access code?"
        description="Scripts using this code will lose access."
        confirmLabel="Delete code"
        confirmTestId="delete-code-confirm"
        loading
        onConfirm={onConfirm}
      />,
    )
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" })
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole("alertdialog")).toBeVisible()
  })

  it("renders an alertdialog with mobile touch targets, loading spinner, and error banner when alert is true", () => {
    const onConfirm = vi.fn()

    const { rerender } = render(
      <ConfirmDialog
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

  it("shows a loading spinner and Unicode ellipsis by default and supports opting out", () => {
    const { rerender } = render(
      <ConfirmDialog
        open
        onOpenChange={vi.fn()}
        title="Delete server?"
        description="Permanent."
        confirmLabel="Delete"
        confirmTestId="default-spinner-confirm"
        loading
        onConfirm={vi.fn()}
      />,
    )
    const confirmButton = screen.getByTestId("default-spinner-confirm")
    expect(confirmButton).toBeDisabled()
    expect(confirmButton).toHaveTextContent("Delete…")
    expect(confirmButton.querySelector('[data-slot="spinner"]')).not.toBeNull()

    rerender(
      <ConfirmDialog
        open
        onOpenChange={vi.fn()}
        title="Delete server?"
        description="Permanent."
        confirmLabel="Delete"
        confirmTestId="default-spinner-confirm"
        loading
        showLoadingSpinner={false}
        onConfirm={vi.fn()}
      />,
    )
    expect(screen.getByTestId("default-spinner-confirm").querySelector('[data-slot="spinner"]')).toBeNull()
  })

  it("localizes default Cancel and Remove labels dynamically when locale changes", () => {
    setLocale("zh-CN")
    render(
      <ConfirmDialog
        open
        onOpenChange={vi.fn()}
        title="Remove?"
        description="Confirm."
        onConfirm={vi.fn()}
      />,
    )
    expect(screen.getByRole("button", { name: common_action_cancel() })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: common_action_remove() })).toBeInTheDocument()
  })

  afterEach(() => {
    setLocale("en")
  })
})
