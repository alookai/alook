import { describe, expect, it } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { Input } from "./input"

describe("Input readOnly vs editable mobile typography and sizing", () => {
  it("keeps 44px touch min-height and 16px coarse-pointer zoom guard on editable default inputs", () => {
    render(<Input aria-label="Webhook name" className="font-mono text-xs" />)
    const el = screen.getByLabelText("Webhook name")
    expect(el.className).toContain("max-sm:min-h-11")
    expect(el.className).toContain("pointer-coarse:min-h-11")
    expect(el.className).toContain("pointer-coarse:text-[max(16px,1rem)]")
    expect(el.className).toContain("sm:text-sm")
  })

  it("omits mobile min-h-11 and 16px zoom overrides on readOnly wells and honors caller text-xs", () => {
    render(
      <Input
        aria-label="Trigger link"
        readOnly
        value="https://alook.test/api/webhooks/bot/bwh_abc"
        className="h-8 font-mono text-xs"
      />,
    )
    const el = screen.getByLabelText("Trigger link")
    expect(el).toHaveAttribute("readonly")
    expect(el.className).not.toContain("max-sm:min-h-11")
    expect(el.className).not.toContain("pointer-coarse:min-h-11")
    expect(el.className).not.toContain("pointer-coarse:text-[max(16px,1rem)]")
    expect(el.className).not.toContain("sm:text-sm")
    expect(el.className).toContain("text-xs")
    expect(el.className).toContain("h-8")
  })

  it("defaults readOnly default-variant inputs to text-sm when caller omits text size", () => {
    render(<Input aria-label="Preview search" readOnly className="pl-9" />)
    const el = screen.getByLabelText("Preview search")
    expect(el.className).toContain("text-sm")
    expect(el.className).not.toContain("text-base")
    expect(el.className).not.toContain("max-sm:min-h-11")
  })

  it("preserves frameless variant without default font classes on editable and readOnly inputs", () => {
    const { rerender } = render(<Input aria-label="Title" variant="frameless" />)
    const editable = screen.getByLabelText("Title")
    expect(editable.className).toContain("max-sm:min-h-11")
    expect(editable.className).not.toContain("text-base")

    rerender(<Input aria-label="Title" variant="frameless" readOnly />)
    const readonlyEl = screen.getByLabelText("Title")
    const readonlyTokens = readonlyEl.className.split(/\s+/)
    expect(readonlyTokens).not.toContain("max-sm:min-h-11")
    expect(readonlyTokens).not.toContain("text-sm")
  })
})
