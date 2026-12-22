import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { MockNetworkPill } from "./mock-network-pill"

describe("MockNetworkPill pointer capture cleanup", () => {
  it("tracks drag by pointerId and cleans up on pointerup and direct lostpointercapture", () => {
    render(<MockNetworkPill />)
    const pill = screen.getByText(/Mock Network/) as HTMLDivElement
    const child = document.createElement("span")
    pill.appendChild(child)
    pill.setPointerCapture = vi.fn()
    pill.releasePointerCapture = vi.fn()
    pill.hasPointerCapture = vi.fn(() => true)

    fireEvent.pointerDown(pill, { pointerId: 9, clientX: 100, clientY: 100 })
    expect(pill.setPointerCapture).toHaveBeenCalledWith(9)

    // Mismatched pointerId move is ignored.
    const initialLeft = pill.style.left
    fireEvent.pointerMove(pill, { pointerId: 10, clientX: 50, clientY: 50 })
    expect(pill.style.left).toBe(initialLeft)

    // Bubbled child lostpointercapture does not stop active drag.
    const bubbled = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(bubbled, "pointerId", { value: 9 })
    fireEvent(child, bubbled)
    fireEvent.pointerMove(pill, { pointerId: 9, clientX: 140, clientY: 130 })
    const movedLeft = pill.style.left
    expect(movedLeft).not.toBe(initialLeft)

    // Direct lostpointercapture ends drag and releases capture if still held.
    const direct = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(direct, "pointerId", { value: 9 })
    fireEvent(pill, direct)
    expect(pill.releasePointerCapture).toHaveBeenCalledWith(9)

    fireEvent.pointerMove(pill, { pointerId: 9, clientX: 200, clientY: 200 })
    expect(pill.style.left).toBe(movedLeft)
  })
})
