import React from "react"
import { describe, expect, it } from "vitest"
import { render } from "@/test/react-dom-harness"
import { SheetBody } from "./sheet"

describe("SheetBody", () => {
  it("renders a plain overflow-hidden container without ScrollArea when scrollable is false", () => {
    const view = render(
      <SheetBody scrollable={false} className="h-full p-0" viewportClassName="overflow-hidden">
        <span>Direct child</span>
      </SheetBody>,
    )
    const body = view.container.querySelector('[data-slot="sheet-body"]')
    expect(body).not.toBeNull()
    expect(body?.textContent).toBe("Direct child")
    expect(view.container.querySelector('[data-slot="scroll-area"]')).toBeNull()
    view.unmount()
  })

  it("wraps children in ScrollArea by default", () => {
    const view = render(
      <SheetBody>
        <span>Scrollable child</span>
      </SheetBody>,
    )
    expect(view.container.querySelector('[data-slot="scroll-area"]')).not.toBeNull()
    expect(view.container.querySelector('[data-slot="sheet-body"]')?.textContent).toBe("Scrollable child")
    view.unmount()
  })
})
