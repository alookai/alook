import { useRef, useState } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  act,
  fireEvent,
  mockElementGeometry,
  render,
  screen,
  setupUser,
  waitFor,
} from "@/test/react-dom-harness"
import {
  resolveOverlayFinalFocus,
  restoreOverlayFocusOnKeyboardClose,
} from "./overlay-focus"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./alert-dialog"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "./context-menu"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "./dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu"
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverTrigger,
} from "./popover"
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "./sheet"
import {
  SwipePopup,
  SwipePortal,
  SwipeRoot,
  SwipeTitle,
  SwipeViewport,
} from "./swipe-container"
import { ProfileCard } from "@/components/community/social/profile-card"

const mobileState = vi.hoisted(() => ({ mobile: false }))

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mobileState.mobile,
}))

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function dispatchTouch(
  target: Element,
  type: "touchStart" | "touchMove" | "touchEnd",
  x: number,
  y: number,
) {
  const point = { clientX: x, clientY: y, identifier: 0, target }
  const event = new Event(type.toLowerCase(), { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    touches: { value: type === "touchEnd" ? [] : [point] },
    changedTouches: { value: [point] },
  })
  fireEvent(target, event)
}

describe("overlay finalFocus policy", () => {
  afterEach(() => {
    mobileState.mobile = false
    vi.restoreAllMocks()
  })

  it("restores focus only for keyboard close interaction types and preserves explicit overrides", () => {
    expect(restoreOverlayFocusOnKeyboardClose("keyboard")).toBe(true)
    expect(restoreOverlayFocusOnKeyboardClose("mouse")).toBe(false)
    expect(restoreOverlayFocusOnKeyboardClose("touch")).toBe(false)
    expect(restoreOverlayFocusOnKeyboardClose("pen")).toBe(false)
    expect(restoreOverlayFocusOnKeyboardClose("")).toBe(false)

    expect(resolveOverlayFinalFocus(undefined)).toBe(restoreOverlayFocusOnKeyboardClose)
    expect(resolveOverlayFinalFocus(false)).toBe(false)
    expect(resolveOverlayFinalFocus(true)).toBe(true)

    const targetRef = { current: document.createElement("button") }
    expect(resolveOverlayFinalFocus(targetRef)).toBe(targetRef)

    const customFn = () => false
    expect(resolveOverlayFinalFocus(customFn)).toBe(customFn)

    const popup = document.createElement("div")
    const insideButton = document.createElement("button")
    const outsideButton = document.createElement("button")
    popup.appendChild(insideButton)
    document.body.appendChild(popup)
    document.body.appendChild(outsideButton)
    try {
      insideButton.focus()
      expect(restoreOverlayFocusOnKeyboardClose("keyboard", popup)).toBe(true)
      expect(restoreOverlayFocusOnKeyboardClose("mouse", popup)).toBe(false)

      outsideButton.focus()
      expect(restoreOverlayFocusOnKeyboardClose("keyboard", popup)).toBe(false)

      outsideButton.blur()
      expect(restoreOverlayFocusOnKeyboardClose("keyboard", popup)).toBe(true)
    } finally {
      popup.remove()
      outsideButton.remove()
    }
  })

  it("gates Sheet finalFocus to keyboard close and ignores pointer/swipe dismissal unless overridden", async () => {
    const user = setupUser()
    const view = render(
      <Sheet>
        <SheetTrigger>Open sheet</SheetTrigger>
        <SheetContent>
          <SheetTitle>Details</SheetTitle>
          <SheetClose>Done</SheetClose>
        </SheetContent>
      </Sheet>,
    )
    const trigger = view.getByRole("button", { name: "Open sheet" })

    await user.click(trigger)
    await screen.findByRole("dialog")
    await user.click(screen.getByRole("button", { name: "Done" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(trigger).not.toHaveFocus()

    await user.click(trigger)
    await screen.findByRole("dialog")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(trigger).toHaveFocus())
    view.unmount()

    const overrideView = render(
      <Sheet>
        <SheetTrigger>Open suppressed sheet</SheetTrigger>
        <SheetContent finalFocus={false}>
          <SheetTitle>Suppressed</SheetTitle>
          <SheetClose>Done</SheetClose>
        </SheetContent>
      </Sheet>,
    )
    const suppressedTrigger = overrideView.getByRole("button", { name: "Open suppressed sheet" })
    await user.click(suppressedTrigger)
    const suppressedDialog = await screen.findByRole("dialog")
    await waitFor(() => expect(suppressedDialog.contains(document.activeElement)).toBe(true))
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(suppressedTrigger).not.toHaveFocus()
    overrideView.unmount()

    mobileState.mobile = true
    const hitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint")
    const swipeView = render(
      <Sheet>
        <SheetTrigger>Open swipe sheet</SheetTrigger>
        <SheetContent side="bottom" showCloseButton={false}>
          <SheetTitle>Swipe details</SheetTitle>
          <div data-testid="sheet-swipe-area">Swipe me down</div>
        </SheetContent>
      </Sheet>,
    )
    const swipeTrigger = swipeView.getByRole("button", { name: "Open swipe sheet" })
    await user.click(swipeTrigger)
    const popup = await screen.findByRole("dialog")
    await waitFor(() => expect(popup.contains(document.activeElement)).toBe(true))
    const swipeArea = screen.getByTestId("sheet-swipe-area")
    const restoreGeometry = mockElementGeometry(popup, {
      width: 390,
      height: 400,
      offsetWidth: 390,
      offsetHeight: 400,
      clientWidth: 390,
      clientHeight: 400,
    })
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => swipeArea,
    })
    try {
      dispatchTouch(swipeArea, "touchStart", 120, 40)
      dispatchTouch(swipeArea, "touchMove", 120, 180)
      dispatchTouch(swipeArea, "touchMove", 120, 340)
      dispatchTouch(swipeArea, "touchEnd", 120, 340)
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
      await flushMicrotasks()
      expect(swipeTrigger).not.toHaveFocus()
    } finally {
      restoreGeometry()
      if (hitTest) Object.defineProperty(document, "elementFromPoint", hitTest)
      else Reflect.deleteProperty(document, "elementFromPoint")
      swipeView.unmount()
    }
  })

  it("gates Dialog and AlertDialog finalFocus to keyboard close while honoring explicit overrides", async () => {
    const user = setupUser()

    function DialogHarness() {
      const targetRef = useRef<HTMLButtonElement | null>(null)
      return (
        <>
          <button ref={targetRef} type="button">Explicit target</button>
          <Dialog>
            <DialogTrigger>Open dialog</DialogTrigger>
            <DialogContent>
              <DialogTitle>Dialog title</DialogTitle>
              <DialogClose>Dismiss</DialogClose>
            </DialogContent>
          </Dialog>
          <Dialog>
            <DialogTrigger>Open override dialog</DialogTrigger>
            <DialogContent finalFocus={targetRef}>
              <DialogTitle>Override title</DialogTitle>
              <DialogClose>Dismiss override</DialogClose>
            </DialogContent>
          </Dialog>
        </>
      )
    }

    const dialogView = render(<DialogHarness />)
    const dialogTrigger = dialogView.getByRole("button", { name: "Open dialog" })
    await user.click(dialogTrigger)
    await screen.findByRole("dialog")
    await user.click(screen.getByRole("button", { name: "Dismiss" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(dialogTrigger).not.toHaveFocus()

    await user.click(dialogTrigger)
    await screen.findByRole("dialog")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(dialogTrigger).toHaveFocus())

    const overrideTrigger = dialogView.getByRole("button", { name: "Open override dialog" })
    const explicitTarget = dialogView.getByRole("button", { name: "Explicit target" })
    await user.click(overrideTrigger)
    await screen.findByRole("dialog")
    await user.click(screen.getByRole("button", { name: "Dismiss override" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(explicitTarget).toHaveFocus())
    dialogView.unmount()

    const alertView = render(
      <AlertDialog>
        <AlertDialogTrigger>Open alert</AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogTitle>Confirm action</AlertDialogTitle>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
        </AlertDialogContent>
      </AlertDialog>,
    )
    const alertTrigger = alertView.getByRole("button", { name: "Open alert" })
    await user.click(alertTrigger)
    await screen.findByRole("alertdialog")
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(alertTrigger).not.toHaveFocus()

    await user.click(alertTrigger)
    await screen.findByRole("alertdialog")
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())
    await user.keyboard("{Enter}")
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    await waitFor(() => expect(alertTrigger).toHaveFocus())
    alertView.unmount()
  })

  it("gates PopoverContent and PopoverPopup finalFocus to keyboard close while honoring overrides", async () => {
    const user = setupUser()

    const contentView = render(
      <div>
        <button type="button">Outside</button>
        <Popover>
          <PopoverTrigger>Open popover</PopoverTrigger>
          <PopoverContent>
            <PopoverClose>Close popover</PopoverClose>
          </PopoverContent>
        </Popover>
      </div>,
    )
    const contentTrigger = contentView.getByRole("button", { name: "Open popover" })
    await user.click(contentTrigger)
    await screen.findByRole("button", { name: "Close popover" })
    await user.click(screen.getByRole("button", { name: "Close popover" }))
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close popover" })).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(contentTrigger).not.toHaveFocus()

    await user.click(contentTrigger)
    await screen.findByRole("button", { name: "Close popover" })
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close popover" })).not.toBeInTheDocument())
    await waitFor(() => expect(contentTrigger).toHaveFocus())
    contentView.unmount()

    const popupView = render(
      <Popover>
        <PopoverTrigger>Open raw popup</PopoverTrigger>
        <PopoverPortal>
          <PopoverPositioner>
            <PopoverPopup>
              <PopoverClose>Close raw popup</PopoverClose>
            </PopoverPopup>
          </PopoverPositioner>
        </PopoverPortal>
      </Popover>,
    )
    const popupTrigger = popupView.getByRole("button", { name: "Open raw popup" })
    await user.click(popupTrigger)
    await screen.findByRole("button", { name: "Close raw popup" })
    await user.click(screen.getByRole("button", { name: "Close raw popup" }))
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close raw popup" })).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(popupTrigger).not.toHaveFocus()

    await user.click(popupTrigger)
    await screen.findByRole("button", { name: "Close raw popup" })
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close raw popup" })).not.toBeInTheDocument())
    await waitFor(() => expect(popupTrigger).toHaveFocus())
    popupView.unmount()

    const overrideView = render(
      <Popover>
        <PopoverTrigger>Open suppressed popover</PopoverTrigger>
        <PopoverContent finalFocus={false}>
          <PopoverClose>Close suppressed popover</PopoverClose>
        </PopoverContent>
      </Popover>,
    )
    const suppressedTrigger = overrideView.getByRole("button", { name: "Open suppressed popover" })
    await user.click(suppressedTrigger)
    const closeSuppressedPopover = await screen.findByRole("button", { name: "Close suppressed popover" })
    act(() => closeSuppressedPopover.focus())
    expect(closeSuppressedPopover).toHaveFocus()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close suppressed popover" })).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(suppressedTrigger).not.toHaveFocus()
    overrideView.unmount()
  })

  it("gates DropdownMenu and ContextMenu finalFocus to keyboard close while honoring overrides", async () => {
    const user = setupUser()
    const dropdownAction = vi.fn()
    const dropdownView = render(
      <DropdownMenu>
        <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onClick={dropdownAction}>Copy link</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    )
    const menuTrigger = dropdownView.getByRole("button", { name: "Open menu" })
    await user.click(menuTrigger)
    await screen.findByRole("menu")
    await user.click(screen.getByRole("menuitem", { name: "Copy link" }))
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(dropdownAction).toHaveBeenCalledOnce()
    expect(menuTrigger).not.toHaveFocus()

    await user.click(menuTrigger)
    await screen.findByRole("menu")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    await waitFor(() => expect(menuTrigger).toHaveFocus())
    dropdownView.unmount()

    const dropdownOverrideView = render(
      <DropdownMenu>
        <DropdownMenuTrigger>Open suppressed menu</DropdownMenuTrigger>
        <DropdownMenuContent finalFocus={false}>
          <DropdownMenuItem>Action</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    )
    const suppressedMenuTrigger = dropdownOverrideView.getByRole("button", { name: "Open suppressed menu" })
    await user.click(suppressedMenuTrigger)
    const actionItem = await screen.findByRole("menuitem", { name: "Action" })
    act(() => actionItem.focus())
    expect(actionItem).toHaveFocus()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(suppressedMenuTrigger).not.toHaveFocus()
    dropdownOverrideView.unmount()

    const contextAction = vi.fn()
    const contextView = render(
      <ContextMenu>
        <ContextMenuTrigger render={<button type="button">Message row</button>} />
        <ContextMenuContent>
          <ContextMenuItem onClick={contextAction}>Copy text</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    )
    const contextTrigger = contextView.getByRole("button", { name: "Message row" })
    fireEvent.contextMenu(contextTrigger)
    await screen.findByRole("menu")
    await user.click(screen.getByRole("menuitem", { name: "Copy text" }))
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(contextAction).toHaveBeenCalledOnce()
    expect(contextTrigger).not.toHaveFocus()

    contextTrigger.focus()
    fireEvent.keyDown(contextTrigger, { key: "F10", shiftKey: true })
    await screen.findByRole("menu")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    await waitFor(() => expect(contextTrigger).toHaveFocus())
    contextView.unmount()

    const contextOverrideView = render(
      <ContextMenu>
        <ContextMenuTrigger render={<button type="button">Suppressed context row</button>} />
        <ContextMenuContent finalFocus={false}>
          <ContextMenuItem>Inspect</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    )
    const suppressedContextTrigger = contextOverrideView.getByRole("button", { name: "Suppressed context row" })
    act(() => suppressedContextTrigger.focus())
    fireEvent.keyDown(suppressedContextTrigger, { key: "F10", shiftKey: true })
    const inspectItem = await screen.findByRole("menuitem", { name: "Inspect" })
    act(() => inspectItem.focus())
    expect(inspectItem).toHaveFocus()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(suppressedContextTrigger).not.toHaveFocus()
    contextOverrideView.unmount()
  })

  it("keeps SwipePopup page kind finalFocus disabled and gates overlay kind to keyboard close", async () => {
    const user = setupUser()

    function SwipeHarness({ kind }: { kind: "overlay" | "page" }) {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Launch {kind}</button>
          <SwipeRoot kind={kind} open={open} onOpenChange={setOpen}>
            <SwipePortal>
              <SwipeViewport>
                <SwipePopup>
                  <SwipeTitle>{kind} surface</SwipeTitle>
                  <button type="button" onClick={() => setOpen(false)}>Close {kind}</button>
                </SwipePopup>
              </SwipeViewport>
            </SwipePortal>
          </SwipeRoot>
        </>
      )
    }

    const overlayView = render(<SwipeHarness kind="overlay" />)
    const overlayBtn = overlayView.getByRole("button", { name: "Launch overlay" })
    await user.click(overlayBtn)
    await screen.findByRole("dialog")
    await user.click(screen.getByRole("button", { name: "Close overlay" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(overlayBtn).not.toHaveFocus()

    await user.click(overlayBtn)
    await screen.findByRole("dialog")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(overlayBtn).toHaveFocus())
    overlayView.unmount()

    const pageView = render(<SwipeHarness kind="page" />)
    const pageBtn = pageView.getByRole("button", { name: "Launch page" })
    await user.click(pageBtn)
    const closePageBtn = await screen.findByRole("button", { name: "Close page" })
    closePageBtn.focus()
    expect(closePageBtn).toHaveFocus()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close page" })).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(pageBtn).not.toHaveFocus()
    pageView.unmount()
  })

  it.each(["mobile", "desktop"] as const)(
    "does not leave stray focus on the triggering avatar when closing %s ProfileCard by pointer, but restores focus on Escape",
    async (bp) => {
      mobileState.mobile = bp === "mobile"
      const user = setupUser()
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

      function ProfileHarness() {
        const [open, setOpen] = useState(false)
        return (
          <QueryClientProvider client={queryClient}>
            <button type="button">Outside area</button>
            <button type="button" onClick={() => setOpen(true)}>
              Open Alice profile
            </button>
            {open && (
              <ProfileCard
                data={{ name: "Alice", avatar: "A", about: "Hi", mutual: 0 }}
                x={40}
                y={60}
                bp={bp}
                onClose={() => setOpen(false)}
              />
            )}
          </QueryClientProvider>
        )
      }

      const view = render(<ProfileHarness />)
      const avatarButton = view.getByRole("button", { name: "Open Alice profile" })

      await user.click(avatarButton)
      await screen.findByTestId("community-profile-card")
      if (bp === "mobile") {
        const overlay = document.querySelector<HTMLElement>('[data-slot="sheet-overlay"]')!
        await user.click(overlay)
      } else {
        await user.click(view.getByRole("button", { name: "Outside area" }))
      }
      await waitFor(() => expect(screen.queryByTestId("community-profile-card")).not.toBeInTheDocument())
      await flushMicrotasks()
      expect(avatarButton).not.toHaveFocus()

      await user.click(avatarButton)
      await screen.findByTestId("community-profile-card")
      await user.keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByTestId("community-profile-card")).not.toBeInTheDocument())
      await waitFor(() => expect(avatarButton).toHaveFocus())
      view.unmount()
    },
  )

  it("does not steal focus back on Escape when focus already moved to another control or menu during close", async () => {
    const user = setupUser()

    function SheetToMenuHarness() {
      const [sheetOpen, setSheetOpen] = useState(false)
      const [menuOpen, setMenuOpen] = useState(false)
      const moreButtonRef = useRef<HTMLButtonElement | null>(null)
      return (
        <>
          <Sheet
            open={sheetOpen}
            onOpenChange={(nextOpen) => {
              setSheetOpen(nextOpen)
              if (!nextOpen) {
                moreButtonRef.current?.focus()
                setMenuOpen(true)
              }
            }}
          >
            <SheetTrigger>Member list</SheetTrigger>
            <SheetContent>
              <SheetTitle>Members</SheetTitle>
              <button type="button">Add members</button>
            </SheetContent>
          </Sheet>
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger ref={moreButtonRef}>More channel options</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Leave</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )
    }

    const view = render(<SheetToMenuHarness />)
    const memberListTrigger = view.getByRole("button", { name: "Member list" })
    const moreOptionsTrigger = view.getByRole("button", { name: "More channel options" })

    await user.click(memberListTrigger)
    await screen.findByRole("dialog")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await screen.findByRole("menu")
    await flushMicrotasks()
    expect(memberListTrigger).not.toHaveFocus()
    expect(
      document.activeElement === moreOptionsTrigger
      || screen.getByRole("menu").contains(document.activeElement),
    ).toBe(true)
    view.unmount()

    function DialogToInputHarness() {
      const [open, setOpen] = useState(false)
      const inputRef = useRef<HTMLInputElement | null>(null)
      return (
        <>
          <input ref={inputRef} aria-label="Message draft" />
          <Dialog
            open={open}
            onOpenChange={(nextOpen) => {
              setOpen(nextOpen)
              if (!nextOpen) inputRef.current?.focus()
            }}
          >
            <DialogTrigger>Open dialog</DialogTrigger>
            <DialogContent>
              <DialogTitle>Details</DialogTitle>
            </DialogContent>
          </Dialog>
        </>
      )
    }

    const dialogView = render(<DialogToInputHarness />)
    const dialogTrigger = dialogView.getByRole("button", { name: "Open dialog" })
    const draftInput = dialogView.getByRole("textbox", { name: "Message draft" })
    await user.click(dialogTrigger)
    await screen.findByRole("dialog")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(draftInput).toHaveFocus()
    expect(dialogTrigger).not.toHaveFocus()
    dialogView.unmount()
  })

  it("forwards keyboard-only initialFocus on non-modal DropdownMenuContent without stealing editor focus on pointer open", async () => {
    const user = setupUser()
    const view = render(
      <>
        <div
          contentEditable
          role="textbox"
          aria-label="Draft editor"
          suppressContentEditableWarning
          tabIndex={0}
        />
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger
            onMouseDown={(event) => {
              if (event.button === 0) event.preventDefault()
            }}
          >
            Attach
          </DropdownMenuTrigger>
          <DropdownMenuContent initialFocus={(openType) => openType === "keyboard"}>
            <DropdownMenuItem>Choose files</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>,
    )

    const editor = view.getByRole("textbox", { name: "Draft editor" })
    const trigger = view.getByRole("button", { name: "Attach" })
    editor.focus()
    expect(editor).toHaveFocus()

    await user.pointer({ keys: "[TouchA]", target: trigger })
    await screen.findByRole("menu")
    await flushMicrotasks()
    expect(editor).toHaveFocus()

    await user.pointer({ keys: "[TouchA]", target: trigger })
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument())
    await flushMicrotasks()
    expect(editor).toHaveFocus()

    trigger.focus()
    await user.keyboard("{Enter}")
    const menu = await screen.findByRole("menu")
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true))
    view.unmount()
  })
})
