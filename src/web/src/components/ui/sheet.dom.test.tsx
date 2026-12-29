import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { Sheet, SheetBody, SheetContent, SheetTitle } from "./sheet"

describe("SheetBody", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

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

  it("skips snap-point documentElement font-size measurement when snapPoints are not configured", () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    const rootStyleReads = vi.fn()
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      if (el === document.documentElement) {
        rootStyleReads()
      }
      return originalGetComputedStyle(el, pseudo)
    })

    const noSnapView = render(
      <Sheet open>
        <SheetContent side="right" showCloseButton={false}>
          <SheetBody scrollable={false}>
            <span>No snap points</span>
          </SheetBody>
        </SheetContent>
      </Sheet>,
    )
    expect(rootStyleReads).not.toHaveBeenCalled()
    noSnapView.unmount()

    const withSnapView = render(
      <Sheet open snapPoints={[0.5, 1]}>
        <SheetContent side="bottom" showCloseButton={false}>
          <SheetBody scrollable={false}>
            <span>With snap points</span>
          </SheetBody>
        </SheetContent>
      </Sheet>,
    )
    expect(rootStyleReads).toHaveBeenCalled()
    withSnapView.unmount()
  })

  it("strips default text-balance from SheetTitle when truncate is passed so single-line titles do not wrap", () => {
    const truncatedView = render(
      <Sheet open>
        <SheetContent side="right" showCloseButton={false}>
          <SheetTitle className="truncate text-sm font-medium">
            Alook Employee Avatar — Production Prompt Spec
          </SheetTitle>
        </SheetContent>
      </Sheet>,
    )
    const truncatedTitle = document.querySelector('[data-slot="sheet-title"]')
    expect(truncatedTitle).not.toBeNull()
    expect(truncatedTitle?.classList.contains("truncate")).toBe(true)
    expect(truncatedTitle?.classList.contains("text-balance")).toBe(false)
    truncatedView.unmount()

    const defaultView = render(
      <Sheet open>
        <SheetContent side="right" showCloseButton={false}>
          <SheetTitle>Standard Sheet Heading</SheetTitle>
        </SheetContent>
      </Sheet>,
    )
    const defaultTitle = document.querySelector('[data-slot="sheet-title"]')
    expect(defaultTitle?.classList.contains("text-balance")).toBe(true)
    defaultView.unmount()
  })
})
