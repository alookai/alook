import { StrictMode, useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { SwipePopup, SwipePortal, SwipeRoot, SwipeViewport } from "@/components/ui/swipe-container"
import {
  hasOpenModalOverlay,
  useModalOverlayOpenEpoch,
  useOnModalOverlayOpen,
} from "./use-modal-overlay-state"

describe("use-modal-overlay-state", () => {
  it("tracks stacked controlled and uncontrolled modal overlays cleanly under StrictMode", async () => {
    function Harness() {
      const [dialogOpen, setDialogOpen] = useState(false)
      const [alertOpen, setAlertOpen] = useState(false)
      const [sheetOpen, setSheetOpen] = useState(false)
      const epoch = useModalOverlayOpenEpoch()
      return (
        <div>
          <span data-testid="modal-epoch">{epoch}</span>
          <button type="button" onClick={() => setDialogOpen((v) => !v)}>Toggle dialog</button>
          <button type="button" onClick={() => setAlertOpen((v) => !v)}>Toggle alert</button>
          <button type="button" onClick={() => setSheetOpen((v) => !v)}>Toggle sheet</button>
          <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
            <DialogContent>
              <DialogTitle>Controlled dialog</DialogTitle>
            </DialogContent>
          </Dialog>
          <AlertDialog open={alertOpen} onOpenChange={setAlertOpen}>
            <AlertDialogContent>
              <AlertDialogTitle>Confirm action</AlertDialogTitle>
            </AlertDialogContent>
          </AlertDialog>
          <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
            <SheetContent>
              <SheetTitle>Side sheet</SheetTitle>
            </SheetContent>
          </Sheet>
          <Dialog>
            <DialogTrigger>Open uncontrolled</DialogTrigger>
            <DialogContent>
              <DialogTitle>Uncontrolled dialog</DialogTitle>
            </DialogContent>
          </Dialog>
        </div>
      )
    }

    const view = render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    )
    const initialEpoch = Number(screen.getByTestId("modal-epoch").textContent)
    expect(hasOpenModalOverlay()).toBe(false)

    fireEvent.click(screen.getByRole("button", { name: "Toggle dialog", hidden: true }))
    await waitFor(() => expect(hasOpenModalOverlay()).toBe(true))
    const epochAfterDialog = Number(screen.getByTestId("modal-epoch").textContent)
    expect(epochAfterDialog).toBeGreaterThan(initialEpoch)

    fireEvent.click(screen.getByRole("button", { name: "Toggle alert", hidden: true }))
    await waitFor(() => {
      expect(Number(screen.getByTestId("modal-epoch").textContent)).toBeGreaterThan(epochAfterDialog)
    })
    const epochAfterAlert = Number(screen.getByTestId("modal-epoch").textContent)

    // Closing one stacked modal keeps hasOpenModalOverlay true and never increments epoch.
    fireEvent.click(screen.getByRole("button", { name: "Toggle alert", hidden: true }))
    expect(hasOpenModalOverlay()).toBe(true)
    expect(Number(screen.getByTestId("modal-epoch").textContent)).toBe(epochAfterAlert)

    fireEvent.click(screen.getByRole("button", { name: "Toggle dialog", hidden: true }))
    await waitFor(() => expect(hasOpenModalOverlay()).toBe(false))
    expect(Number(screen.getByTestId("modal-epoch").textContent)).toBe(epochAfterAlert)

    // Modal Sheet registers too.
    fireEvent.click(screen.getByRole("button", { name: "Toggle sheet", hidden: true }))
    await waitFor(() => expect(hasOpenModalOverlay()).toBe(true))
    fireEvent.click(screen.getByRole("button", { name: "Toggle sheet", hidden: true }))
    await waitFor(() => expect(hasOpenModalOverlay()).toBe(false))

    // Uncontrolled Dialog registers via trigger and cleans up on unmount.
    fireEvent.click(screen.getByRole("button", { name: "Open uncontrolled", hidden: true }))
    await waitFor(() => expect(hasOpenModalOverlay()).toBe(true))
    view.unmount()
    expect(hasOpenModalOverlay()).toBe(false)
  })

  it("ignores non-modal dialogs, non-modal sheets, and page swipe containers", () => {
    const view = render(
      <div>
        <Dialog open modal={false}>
          <DialogContent>
            <DialogTitle>Non-modal dialog</DialogTitle>
          </DialogContent>
        </Dialog>
        <Sheet open modal={false}>
          <SheetContent>
            <SheetTitle>Non-modal sheet</SheetTitle>
          </SheetContent>
        </Sheet>
        <SwipeRoot kind="page" open trackModalOverlay>
          <SwipePortal inline>
            <SwipeViewport>
              <SwipePopup>Page content</SwipePopup>
            </SwipeViewport>
          </SwipePortal>
        </SwipeRoot>
      </div>,
    )
    expect(hasOpenModalOverlay()).toBe(false)
    view.unmount()
  })

  it("syncs lastEpoch while disabled so closing a child modal never fires a stale collapse", async () => {
    const onModalOpen = vi.fn()

    function Harness() {
      const [suspended, setSuspended] = useState(false)
      const [childModalOpen, setChildModalOpen] = useState(false)
      const [unrelatedModalOpen, setUnrelatedModalOpen] = useState(false)
      useOnModalOverlayOpen(!suspended, onModalOpen)
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              setSuspended(true)
              setChildModalOpen(true)
            }}
          >
            Open child preview
          </button>
          <button
            type="button"
            onClick={() => {
              setChildModalOpen(false)
              setSuspended(false)
            }}
          >
            Close child preview
          </button>
          <button type="button" onClick={() => setUnrelatedModalOpen(true)}>
            Open unrelated modal
          </button>
          <Sheet open={childModalOpen} onOpenChange={setChildModalOpen}>
            <SheetContent>
              <SheetTitle>Child preview</SheetTitle>
            </SheetContent>
          </Sheet>
          <Dialog open={unrelatedModalOpen} onOpenChange={setUnrelatedModalOpen}>
            <DialogContent>
              <DialogTitle>Unrelated modal</DialogTitle>
            </DialogContent>
          </Dialog>
        </div>
      )
    }

    const view = render(<Harness />)
    fireEvent.click(screen.getByRole("button", { name: "Open child preview", hidden: true }))
    await waitFor(() => expect(hasOpenModalOverlay()).toBe(true))
    expect(onModalOpen).not.toHaveBeenCalled()

    // Closing the child preview re-enables the hook; it must NOT fire a stale collapse.
    fireEvent.click(screen.getByRole("button", { name: "Close child preview", hidden: true }))
    await waitFor(() => expect(hasOpenModalOverlay()).toBe(false))
    await act(async () => {})
    expect(onModalOpen).not.toHaveBeenCalled()

    // Opening a subsequent unrelated modal fires once.
    fireEvent.click(screen.getByRole("button", { name: "Open unrelated modal", hidden: true }))
    await waitFor(() => expect(onModalOpen).toHaveBeenCalledTimes(1))
    view.unmount()
  })
})
