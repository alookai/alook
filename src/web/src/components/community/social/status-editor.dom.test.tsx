import React from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { StatusEditor } from "./status-editor"

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PopoverTrigger: ({ render: trigger }: { render: React.ReactElement }) => trigger,
  PopoverContent: ({ children, className }: React.PropsWithChildren<{ className?: string }>) => (
    <div data-testid="status-popover-content" className={className}>
      {children}
    </div>
  ),
}))

vi.mock("../messages/emoji-picker", () => ({
  EmojiPickerPopover: ({
    children,
    onPick,
  }: React.PropsWithChildren<{ onPick: (emoji: string) => void }>) => (
    <div data-testid="emoji-picker-wrap" onClick={() => onPick("🚀")}>
      {children}
    </div>
  ),
}))

describe("StatusEditor", () => {
  it("separates presets from custom status with spacing (no Separator rule) and commits changes", () => {
    const onChange = vi.fn()
    const view = render(
      <StatusEditor emoji="☕" text="Focus" onChange={onChange}>
        <button type="button">Edit status</button>
      </StatusEditor>,
    )

    const content = view.getByTestId("status-popover-content")
    expect(content).toHaveClass("flex", "flex-col", "gap-3")
    expect(content.querySelector('[data-slot="separator"]')).toBeNull()

    fireEvent.click(view.getByRole("button", { name: /Vibing/i }))
    expect(onChange).toHaveBeenCalledWith("🎧", "Vibing")

    const input = view.getByPlaceholderText("Custom status…")
    fireEvent.change(input, { target: { value: "Shipping PR" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onChange).toHaveBeenCalledWith("☕", "Shipping PR")

    fireEvent.click(view.getByRole("button", { name: /Clear status/i }))
    expect(onChange).toHaveBeenCalledWith(null, null)
  })
})
