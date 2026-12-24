import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import {
  Popover,
  PopoverBackdrop,
  PopoverClose,
  PopoverContent,
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverTitle,
  PopoverTrigger,
} from "./popover"

function dispatchMouseSequence(target: Element) {
  const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
  const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
  const pointerUp = new Event("pointerup", { bubbles: true, cancelable: true })
  const mouseUp = new MouseEvent("mouseup", { bubbles: true, cancelable: true })
  const click = new MouseEvent("click", { bubbles: true, cancelable: true })
  act(() => {
    target.dispatchEvent(pointerDown)
    target.dispatchEvent(mouseDown)
    target.dispatchEvent(pointerUp)
    target.dispatchEvent(mouseUp)
    target.dispatchEvent(click)
  })
  return { pointerDown, mouseDown, click }
}

function dispatchTouchSequence(target: Element) {
  const touchStart = new Event("touchstart", { bubbles: true, cancelable: true })
  const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
  Object.defineProperty(pointerDown, "pointerType", { value: "touch" })
  const touchEnd = new Event("touchend", { bubbles: true, cancelable: true })
  const pointerUp = new Event("pointerup", { bubbles: true, cancelable: true })
  const click = new MouseEvent("click", { bubbles: true, cancelable: true })
  act(() => {
    target.dispatchEvent(touchStart)
    target.dispatchEvent(pointerDown)
    target.dispatchEvent(touchEnd)
    target.dispatchEvent(pointerUp)
    target.dispatchEvent(click)
  })
  return { touchStart, pointerDown, click }
}

describe("Popover unified outside-click dismissal", () => {
  it("closes on outside mouse/touch press without firing underlying click, toggles cleanly via trigger, and keeps inside clicks + Escape focus working", async () => {
    const onOutsideClick = vi.fn()
    const onInsideClick = vi.fn()

    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={onOutsideClick}>Outside link</button>
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger>Toggle popover</PopoverTrigger>
            <PopoverContent>
              <button type="button" onClick={onInsideClick}>Inside item</button>
            </PopoverContent>
          </Popover>
        </div>
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole("button", { name: "Toggle popover" })
    const outside = screen.getByRole("button", { name: "Outside link" })

    // 1. Mouse outside click closes popover and swallows underlying click.
    fireEvent.click(trigger)
    await screen.findByRole("button", { name: "Inside item" })
    const mouse = dispatchMouseSequence(outside)
    await waitFor(() => expect(screen.queryByRole("button", { name: "Inside item" })).toBeNull())
    expect(mouse.pointerDown.defaultPrevented).toBe(true)
    expect(mouse.click.defaultPrevented).toBe(true)
    expect(onOutsideClick).not.toHaveBeenCalled()

    // Subsequent click on outside button works normally.
    fireEvent.click(outside)
    expect(onOutsideClick).toHaveBeenCalledTimes(1)

    // 2. Touch outside tap closes popover and swallows underlying tap.
    fireEvent.click(trigger)
    await screen.findByRole("button", { name: "Inside item" })
    const touch = dispatchTouchSequence(outside)
    await waitFor(() => expect(screen.queryByRole("button", { name: "Inside item" })).toBeNull())
    expect(touch.touchStart.defaultPrevented).toBe(true)
    expect(touch.click.defaultPrevented).toBe(true)
    expect(onOutsideClick).toHaveBeenCalledTimes(1)

    // 3. Clicking own trigger toggles closed cleanly without reopening.
    fireEvent.click(trigger)
    await screen.findByRole("button", { name: "Inside item" })
    dispatchMouseSequence(trigger)
    await waitFor(() => expect(screen.queryByRole("button", { name: "Inside item" })).toBeNull())

    // 4. Inside clicks work normally.
    fireEvent.click(trigger)
    const inside = await screen.findByRole("button", { name: "Inside item" })
    fireEvent.click(inside)
    expect(onInsideClick).toHaveBeenCalledTimes(1)

    // 5. Escape still closes cleanly.
    fireEvent.keyDown(inside, { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("button", { name: "Inside item" })).toBeNull())
  })

  it("closes nested popovers top-down (LIFO) without clicking through to parent or outside elements", async () => {
    const onOutsideClick = vi.fn()
    const onParentAction = vi.fn()

    function NestedHarness() {
      const [outerOpen, setOuterOpen] = useState(false)
      const [innerOpen, setInnerOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={onOutsideClick}>Outside button</button>
          <Popover open={outerOpen} onOpenChange={setOuterOpen}>
            <PopoverTrigger>Open outer</PopoverTrigger>
            <PopoverContent>
              <button type="button" onClick={onParentAction}>Parent action</button>
              <Popover open={innerOpen} onOpenChange={setInnerOpen}>
                <PopoverTrigger>Open inner</PopoverTrigger>
                <PopoverContent>
                  <span>Inner body</span>
                </PopoverContent>
              </Popover>
            </PopoverContent>
          </Popover>
        </div>
      )
    }

    render(<NestedHarness />)
    fireEvent.click(screen.getByRole("button", { name: "Open outer" }))
    fireEvent.click(await screen.findByRole("button", { name: "Open inner" }))
    await screen.findByText("Inner body")

    // First outside press closes ONLY inner popover and swallows click.
    dispatchMouseSequence(screen.getByRole("button", { name: "Outside button" }))
    await waitFor(() => expect(screen.queryByText("Inner body")).toBeNull())
    expect(screen.getByRole("button", { name: "Parent action" })).toBeVisible()
    expect(onOutsideClick).not.toHaveBeenCalled()

    // Second outside press closes outer popover and swallows click.
    dispatchMouseSequence(screen.getByRole("button", { name: "Outside button" }))
    await waitFor(() => expect(screen.queryByRole("button", { name: "Parent action" })).toBeNull())
    expect(onOutsideClick).not.toHaveBeenCalled()
    expect(onParentAction).not.toHaveBeenCalled()
  })

  it("does not swallow outside clicks for hover-opened openOnHover popovers", async () => {
    const onOutsideClick = vi.fn()
    render(
      <div>
        <button type="button" onClick={onOutsideClick}>Outside action</button>
        <Popover>
          <PopoverTrigger openOnHover delay={0}>Hover trigger</PopoverTrigger>
          <PopoverContent initialFocus={false} finalFocus={false}>
            <span>Hover preview</span>
          </PopoverContent>
        </Popover>
      </div>,
    )

    const trigger = screen.getByRole("button", { name: "Hover trigger" })
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" })
    fireEvent.mouseEnter(trigger)
    fireEvent.mouseMove(trigger)
    await screen.findByText("Hover preview")

    const outside = screen.getByRole("button", { name: "Outside action" })
    dispatchMouseSequence(outside)
    expect(onOutsideClick).toHaveBeenCalledTimes(1)
  })

  it("exports Base UI composition parts and portals PopoverContent into document.body at z-index 60", async () => {
    for (const part of [PopoverBackdrop, PopoverClose, PopoverPopup, PopoverPortal, PopoverPositioner, PopoverTitle]) {
      expect(typeof part).toBe("function")
    }
    render(
      <Popover defaultOpen>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent><span>Portaled body</span></PopoverContent>
      </Popover>,
    )
    const body = await screen.findByText("Portaled body")
    const popup = body.closest('[data-slot="popover-content"]')
    const positioner = popup?.parentElement as HTMLElement | null
    expect(popup).not.toBeNull()
    expect(positioner?.style.zIndex).toBe("60")
    expect(document.body.contains(body)).toBe(true)
  })
})
