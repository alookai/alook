import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
} from "./alert-dialog"
import { Dialog, DialogContent, DialogTitle } from "./dialog"
import { PopoverLayerProvider } from "@/lib/popover-layer"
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
import { Sheet, SheetContent, SheetTitle } from "./sheet"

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

  it("layers shell popovers at z-index 45 and keeps overrides and in-modal popovers at z-index 60", async () => {
    const view = render(
      <PopoverLayerProvider value="shell">
        <Popover defaultOpen>
          <PopoverTrigger>Shell content trigger</PopoverTrigger>
          <PopoverContent><span>Shell content body</span></PopoverContent>
        </Popover>
        <Popover defaultOpen>
          <PopoverTrigger>Shell positioner trigger</PopoverTrigger>
          <PopoverPortal>
            <PopoverPositioner>
              <PopoverPopup><span>Shell positioner body</span></PopoverPopup>
            </PopoverPositioner>
          </PopoverPortal>
        </Popover>
        <Popover defaultOpen>
          <PopoverTrigger>Explicit floating trigger</PopoverTrigger>
          <PopoverContent layer="floating"><span>Explicit floating body</span></PopoverContent>
        </Popover>
        <Popover defaultOpen>
          <PopoverTrigger>Explicit shell positioner</PopoverTrigger>
          <PopoverPortal>
            <PopoverPositioner layer="floating">
              <PopoverPopup><span>Explicit floating positioner</span></PopoverPopup>
            </PopoverPositioner>
          </PopoverPortal>
        </Popover>
      </PopoverLayerProvider>,
    )

    const shellContent = await screen.findByText("Shell content body")
    expect((shellContent.closest('[data-slot="popover-content"]')?.parentElement as HTMLElement | null)?.style.zIndex)
      .toBe("45")

    const shellPositioner = await screen.findByText("Shell positioner body")
    expect((shellPositioner.closest('[data-slot="popover-positioner"]') as HTMLElement | null)?.style.zIndex)
      .toBe("45")

    const floatingContent = await screen.findByText("Explicit floating body")
    const floatingContentPos = floatingContent.closest('[data-slot="popover-content"]')?.parentElement
    expect((floatingContentPos as HTMLElement | null)?.style.zIndex).toBe("60")

    const floatingPositioner = await screen.findByText("Explicit floating positioner")
    expect((floatingPositioner.closest('[data-slot="popover-positioner"]') as HTMLElement | null)?.style.zIndex)
      .toBe("60")
    view.unmount()

    // Dialog, AlertDialog, and Sheet reset PopoverLayerProvider back to "floating" (zIndex: 60)
    // even when mounted inside a shell provider.
    const modalView = render(
      <PopoverLayerProvider value="shell">
        <Dialog open>
          <DialogContent>
            <DialogTitle>In-rail dialog</DialogTitle>
            <Popover defaultOpen>
              <PopoverTrigger>In-dialog trigger</PopoverTrigger>
              <PopoverContent><span>In-dialog popover</span></PopoverContent>
            </Popover>
          </DialogContent>
        </Dialog>
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogTitle>In-rail alert</AlertDialogTitle>
            <Popover defaultOpen>
              <PopoverTrigger>In-alert trigger</PopoverTrigger>
              <PopoverContent><span>In-alert popover</span></PopoverContent>
            </Popover>
          </AlertDialogContent>
        </AlertDialog>
        <Sheet open>
          <SheetContent>
            <SheetTitle>In-rail sheet</SheetTitle>
            <Popover defaultOpen>
              <PopoverTrigger>In-sheet trigger</PopoverTrigger>
              <PopoverContent><span>In-sheet popover</span></PopoverContent>
            </Popover>
          </SheetContent>
        </Sheet>
      </PopoverLayerProvider>,
    )

    for (const label of ["In-dialog popover", "In-alert popover", "In-sheet popover"]) {
      const node = await screen.findByText(label)
      expect((node.closest('[data-slot="popover-content"]')?.parentElement as HTMLElement | null)?.style.zIndex)
        .toBe("60")
    }
    modalView.unmount()
  })

  it("auto-collapses shell popovers on modal open unless keepOpenOnModalOverlay is set", async () => {
    function Harness({ modalOpen, suspended }: { modalOpen: boolean; suspended: boolean }) {
      const [controlledOpen, setControlledOpen] = useState(true)
      const [keptOpen, setKeptOpen] = useState(true)
      const [floatingOpen, setFloatingOpen] = useState(true)
      return (
        <div>
          <PopoverLayerProvider value="shell">
            <Popover open={controlledOpen} onOpenChange={setControlledOpen} dismissOutside={false}>
              <PopoverTrigger>Controlled shell</PopoverTrigger>
              <PopoverContent><span>Controlled shell body</span></PopoverContent>
            </Popover>
            <Popover defaultOpen dismissOutside={false}>
              <PopoverTrigger>Uncontrolled shell</PopoverTrigger>
              <PopoverContent><span>Uncontrolled shell body</span></PopoverContent>
            </Popover>
            <Popover
              open={keptOpen}
              onOpenChange={setKeptOpen}
              dismissOutside={false}
              keepOpenOnModalOverlay={suspended}
            >
              <PopoverTrigger>Suspended shell</PopoverTrigger>
              <PopoverContent><span>Suspended shell body</span></PopoverContent>
            </Popover>
          </PopoverLayerProvider>
          <Popover open={floatingOpen} onOpenChange={setFloatingOpen} dismissOutside={false}>
            <PopoverTrigger>Floating</PopoverTrigger>
            <PopoverContent><span>Floating body</span></PopoverContent>
          </Popover>
          <Dialog open={modalOpen}>
            <DialogContent>
              <DialogTitle>Modal overlay</DialogTitle>
            </DialogContent>
          </Dialog>
        </div>
      )
    }

    const view = render(<Harness modalOpen={false} suspended />)
    await screen.findByText("Controlled shell body")
    await screen.findByText("Uncontrolled shell body")
    await screen.findByText("Suspended shell body")
    await screen.findByText("Floating body")

    view.rerender(<Harness modalOpen suspended />)

    await waitFor(() => {
      expect(screen.queryByText("Controlled shell body")).toBeNull()
      expect(screen.queryByText("Uncontrolled shell body")).toBeNull()
    })
    expect(screen.getByText("Suspended shell body")).toBeInTheDocument()
    expect(screen.getByText("Floating body")).toBeInTheDocument()

    // Closing the modal and clearing keepOpenOnModalOverlay must not retroactively dismiss.
    view.rerender(<Harness modalOpen={false} suspended={false} />)
    await act(async () => {})
    expect(screen.getByText("Suspended shell body")).toBeInTheDocument()
    view.unmount()
  })
})
