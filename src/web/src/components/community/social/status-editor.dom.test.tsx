import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { fireEvent, render } from "@/test/react-dom-harness"
import { StatusEditor } from "./status-editor"

afterEach(() => {
  setLocale("en", { reload: false })
})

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

  it("displays localized preset labels while persisting canonical English preset wire values", () => {
    setLocale("zh-CN", { reload: false })
    const onChange = vi.fn()
    const view = render(
      <StatusEditor emoji={null} text={null} onChange={onChange}>
        <button type="button">Edit</button>
      </StatusEditor>,
    )

    const presetButton = view.getByRole("button", {
      name: new RegExp(m.community_social_status_preset_vibing()),
    })
    fireEvent.click(presetButton)
    expect(onChange).toHaveBeenCalledWith("🎧", "Vibing")
    expect(view.getByPlaceholderText(m.community_social_status_placeholder())).toBeTruthy()
  })
})
