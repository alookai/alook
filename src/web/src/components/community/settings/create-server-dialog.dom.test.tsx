import React from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { CreateServerDialog } from "./create-server-dialog"

vi.mock("@/components/avatar", () => ({ SeededBackdrop: () => null }))
vi.mock("../image-crop-dialog", () => ({ ImageCropDialog: () => null }))

describe("CreateServerDialog presentation", () => {
  it("keeps normal creation in a dialog and submits a trimmed name", () => {
    const onCreateServer = vi.fn()
    const onClose = vi.fn()
    const view = render(<CreateServerDialog onClose={onClose} onCreateServer={onCreateServer} />)
    const input = screen.getByRole("textbox", { name: "Server name" })
    expect(screen.getByRole("dialog")).toBeTruthy()
    expect(view.container.contains(input)).toBe(false)
    fireEvent.change(input, { target: { value: "  Studio  " } })
    fireEvent.click(screen.getByRole("button", { name: "Create server" }))
    expect(onCreateServer).toHaveBeenCalledExactlyOnceWith("Studio", undefined)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("renders controlled preview names inline without taking focus", () => {
    const outside = document.createElement("button")
    document.body.appendChild(outside)
    outside.focus()
    const view = render(<CreateServerDialog onClose={vi.fn()} previewName="Studio" />)
    try {
      const input = view.container.querySelector<HTMLInputElement>('input[aria-label="Server name"]')!
      expect(input.value).toBe("Studio")
      expect(view.container.querySelector('[data-slot="dialog-content"]')?.hasAttribute("inert")).toBe(true)
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(document.activeElement).toBe(outside)
      view.rerender(<CreateServerDialog onClose={vi.fn()} previewName="Studio team" />)
      expect(input.value).toBe("Studio team")
    } finally {
      outside.remove()
    }
  })

  it("omits Caveat stroke and horizontal shift on CJK preview initials while keeping Latin unchanged", () => {
    const view = render(<CreateServerDialog onClose={vi.fn()} previewName={"\u798f Alook"} />)
    const previewButton = view.container.querySelector('button[aria-label="Upload server icon"]')!
    const cjkSpan = Array.from(previewButton.querySelectorAll("span")).find((el) => el.textContent === "\u798f")!
    expect(cjkSpan.className).toContain("leading-none")
    expect(cjkSpan.className).not.toContain("[-webkit-text-stroke:0.5px_currentColor]")
    expect(cjkSpan.className).not.toContain("-translate-x-0.5")

    view.rerender(<CreateServerDialog onClose={vi.fn()} previewName="Alook" />)
    const latinSpan = Array.from(previewButton.querySelectorAll("span")).find((el) => el.textContent === "A")!
    expect(latinSpan.className).toContain("leading-none")
    expect(latinSpan.className).toContain("[-webkit-text-stroke:0.5px_currentColor]")
    expect(latinSpan.className).toContain("-translate-x-0.5")
  })

  it("ignores Enter during IME composition (keyCode 229) and submits on clean Enter", () => {
    const onCreateServer = vi.fn()
    const onClose = vi.fn()
    render(<CreateServerDialog onClose={onClose} onCreateServer={onCreateServer} />)
    const input = screen.getByRole("textbox", { name: "Server name" })
    fireEvent.change(input, { target: { value: "Design Lab" } })
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(onCreateServer).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: "Enter" })
    expect(onCreateServer).toHaveBeenCalledExactlyOnceWith("Design Lab", undefined)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
