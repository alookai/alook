import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { LandingClosingCollage } from "./landing-closing-collage"

describe("LandingClosingCollage pointer capture cleanup", () => {
  it("clears dragging state on direct lostpointercapture while ignoring bubbled child events", () => {
    const { container } = render(<LandingClosingCollage />)
    const piece = container.querySelector<HTMLElement>("[style*='--drag-x']")!
    const child = piece.firstElementChild as HTMLElement
    piece.setPointerCapture = vi.fn()

    fireEvent.pointerDown(piece, { button: 0, pointerId: 5, clientX: 10, clientY: 20 })
    expect(piece.dataset.dragging).toBe("true")
    expect(piece.setPointerCapture).toHaveBeenCalledWith(5)

    // Bubbled lostpointercapture from a child SVG must NOT cancel the drag.
    const bubbled = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(bubbled, "pointerId", { value: 5 })
    fireEvent(child, bubbled)
    fireEvent.pointerMove(piece, { pointerId: 5, clientX: 35, clientY: 50 })
    expect(piece.dataset.dragging).toBe("true")
    expect(piece.style.getPropertyValue("--drag-x")).toBe("25px")
    expect(piece.style.getPropertyValue("--drag-y")).toBe("30px")

    // Direct lostpointercapture ends the drag cleanly.
    const direct = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(direct, "pointerId", { value: 5 })
    fireEvent(piece, direct)
    expect(piece.dataset.dragging).toBeUndefined()

    fireEvent.pointerMove(piece, { pointerId: 5, clientX: 90, clientY: 90 })
    expect(piece.style.getPropertyValue("--drag-x")).toBe("25px")
    expect(piece.style.getPropertyValue("--drag-y")).toBe("30px")
  })
})
