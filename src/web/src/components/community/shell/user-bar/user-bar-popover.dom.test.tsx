import { createElement, forwardRef, type ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, createMatchMediaMock, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"

const positionerPropsSpy = vi.fn()
const popoverPropsSpy = vi.fn()
const popupPropsSpy = vi.fn()

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children, ...props }: { children: ReactNode } & Record<string, unknown>) => {
    popoverPropsSpy(props)
    return createElement("div", null, children)
  },
  PopoverLayerProvider: ({ children }: { children: ReactNode }) => children,
  PopoverPortal: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  PopoverPositioner: ({ children, ...props }: { children: ReactNode } & Record<string, unknown>) => {
    positionerPropsSpy(props)
    return createElement("div", null, children)
  },
  PopoverPopup: forwardRef<HTMLDivElement, { children?: ReactNode; className?: string; [key: string]: unknown }>(
    function MockPopoverPopup({ children, className, ...props }, ref) {
      popupPropsSpy(props)
      return createElement("div", { ref, className }, children as ReactNode)
    },
  ),
}))

import { UserBarPopover } from "./user-bar-popover"

describe("UserBarPopover", () => {
  it("pins the popover above the user bar and shifts inside safe bounds without flipping sideways", () => {
    positionerPropsSpy.mockClear()
    const anchor = { current: document.createElement("div") }
    render(
      <UserBarPopover anchor={anchor} inbox onDismiss={vi.fn()} onEscape={vi.fn()}>
        <div data-testid="inbox-body">Inbox</div>
      </UserBarPopover>,
    )

    expect(positionerPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      anchor,
      side: "top",
      align: "start",
      sideOffset: 8,
      collisionPadding: 8,
      sticky: true,
      trackAvailableSize: false,
      trackAnchorAncestors: false,
      collisionAvoidance: { side: "shift", align: "shift", fallbackAxisSide: "none" },
    }))
    const inboxPopup = document.querySelector("[data-testid='inbox-body']")?.parentElement?.parentElement
    expect(inboxPopup?.className).toContain("w-146")
    expect(inboxPopup?.className).toContain("pointer-events-none")

    const onInitialFocus = vi.fn()
    popupPropsSpy.mockClear()
    const profileView = render(
      <UserBarPopover anchor={anchor} onDismiss={vi.fn()} onEscape={vi.fn()} onInitialFocus={onInitialFocus}>
        <div data-testid={tid.userBarExtension}>
          <div data-testid="profile-body">Profile</div>
        </div>
      </UserBarPopover>,
    )
    const profilePopup = profileView.getByTestId("profile-body").parentElement?.parentElement?.parentElement
    expect(profilePopup?.className).toContain("w-80")
    expect(profilePopup?.className).not.toContain("w-146")
    const initialFocus = popupPropsSpy.mock.calls.at(-1)?.[0].initialFocus as () => HTMLElement | false
    expect(initialFocus()).toBe(profileView.getByTestId(tid.userBarExtension))
    expect(onInitialFocus).toHaveBeenCalledOnce()
    profileView.unmount()
  })

  it("cancels outside-press only for interactive User Bar buttons and dismisses on blank User Bar space", () => {
    popoverPropsSpy.mockClear()
    const onDismiss = vi.fn()
    const onEscape = vi.fn()
    const userBar = document.createElement("div")
    userBar.dataset.testid = tid.userBar
    const blank = document.createElement("div")
    const button = document.createElement("button")
    const icon = document.createElement("span")
    button.appendChild(icon)
    userBar.appendChild(blank)
    userBar.appendChild(button)
    document.body.appendChild(userBar)
    const renderer = render(
      <UserBarPopover anchor={{ current: userBar }} onDismiss={onDismiss} onEscape={onEscape}>
        <div>Inbox</div>
      </UserBarPopover>,
    )
    const onOpenChange = popoverPropsSpy.mock.calls.at(-1)?.[0].onOpenChange as (
      open: boolean,
      details: { reason: string; event: Event; cancel: () => void },
    ) => void

    const buttonCancel = vi.fn()
    onOpenChange(false, { reason: "outside-press", event: { target: icon } as unknown as Event, cancel: buttonCancel })
    expect(buttonCancel).toHaveBeenCalledOnce()
    expect(onDismiss).not.toHaveBeenCalled()

    const blankCancel = vi.fn()
    onOpenChange(false, { reason: "outside-press", event: { target: blank } as unknown as Event, cancel: blankCancel })
    expect(blankCancel).not.toHaveBeenCalled()
    expect(onDismiss).toHaveBeenCalledOnce()

    const escapeCancel = vi.fn()
    onOpenChange(false, { reason: "escape-key", event: { target: document.body } as unknown as Event, cancel: escapeCancel })
    expect(escapeCancel).not.toHaveBeenCalled()
    expect(onEscape).toHaveBeenCalledOnce()

    renderer.unmount()
    userBar.remove()
  })

  it("dismisses desktop Inbox and swallows outside clicks while honoring dismissSuspended", async () => {
    const onDismiss = vi.fn()
    const outsideAction = vi.fn()
    const outsideButton = document.createElement("button")
    outsideButton.addEventListener("click", outsideAction)
    document.body.appendChild(outsideButton)

    const renderer = render(
      <UserBarPopover anchor={{ current: null }} inbox onDismiss={onDismiss} onEscape={vi.fn()}>
        <div data-testid={tid.userBarExtension}>Inbox</div>
      </UserBarPopover>,
    )

    await act(async () => {
      outsideButton.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
      outsideButton.click()
    })
    expect(onDismiss).toHaveBeenCalledOnce()
    expect(outsideAction).not.toHaveBeenCalled()

    onDismiss.mockClear()
    renderer.rerender(
      <UserBarPopover anchor={{ current: null }} inbox dismissSuspended onDismiss={onDismiss} onEscape={vi.fn()}>
        <div data-testid={tid.userBarExtension}>Inbox</div>
      </UserBarPopover>,
    )
    await act(async () => {
      outsideButton.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
      outsideButton.click()
    })
    expect(onDismiss).not.toHaveBeenCalled()
    expect(outsideAction).toHaveBeenCalledOnce()

    renderer.unmount()
    outsideButton.remove()
  })

  it("retains closing DOM when dismissNonce increments before open turns false, and unmounts immediately on programmatic close", () => {
    const anchor = { current: document.createElement("div") }
    const renderer = render(
      <UserBarPopover open anchor={anchor} inbox dismissNonce={0} onDismiss={vi.fn()} onEscape={vi.fn()}>
        <div data-testid="inbox-retract">Inbox v1</div>
      </UserBarPopover>,
    )
    expect(renderer.getByTestId("inbox-retract")).toBeInTheDocument()

    // Simulate dismissNonce incrementing while open is still true on an intermediate render
    renderer.rerender(
      <UserBarPopover open anchor={anchor} inbox dismissNonce={1} onDismiss={vi.fn()} onEscape={vi.fn()}>
        <div data-testid="inbox-retract">Inbox v2</div>
      </UserBarPopover>,
    )
    // Next render closes the popover — retained snapshot must remain mounted so the close morph plays
    renderer.rerender(
      <UserBarPopover open={false} anchor={anchor} inbox dismissNonce={1} onDismiss={vi.fn()} onEscape={vi.fn()}>
        {null}
      </UserBarPopover>,
    )
    expect(renderer.getByTestId("inbox-retract")).toBeInTheDocument()

    // Complete close animation -> clears retained DOM
    const onOpenChangeComplete = popoverPropsSpy.mock.calls.at(-1)?.[0].onOpenChangeComplete as (open: boolean) => void
    act(() => {
      onOpenChangeComplete(false)
    })
    expect(renderer.queryByTestId("inbox-retract")).toBeNull()

    // Programmatic close without incrementing dismissNonce unmounts immediately
    renderer.rerender(
      <UserBarPopover open anchor={anchor} inbox dismissNonce={1} onDismiss={vi.fn()} onEscape={vi.fn()}>
        <div data-testid="inbox-retract">Inbox v3</div>
      </UserBarPopover>,
    )
    renderer.rerender(
      <UserBarPopover open={false} anchor={anchor} inbox dismissNonce={1} onDismiss={vi.fn()} onEscape={vi.fn()}>
        {null}
      </UserBarPopover>,
    )
    expect(renderer.queryByTestId("inbox-retract")).toBeNull()
  })

  it("aligns desktop Inbox open morph origin and uniform GPU lift without scaling the backdrop", () => {
    const animateSpy = vi.fn(() => ({ cancel: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const originalAnimate = HTMLElement.prototype.animate
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(createMatchMediaMock(false))
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 8, top: 364, width: 399, height: 524, right: 407, bottom: 888, x: 8, y: 364, toJSON: () => ({}),
    } as DOMRect)
    HTMLElement.prototype.animate = animateSpy as unknown as typeof HTMLElement.prototype.animate
    try {
      const renderer = render(
        <UserBarPopover open anchor={{ current: null }} inbox onDismiss={vi.fn()} onEscape={vi.fn()}>
          <div data-testid="inbox-origin-body">Inbox</div>
        </UserBarPopover>,
      )
      const card = renderer.getByTestId("inbox-origin-body").parentElement!
      expect(card).toHaveAttribute("data-alook-userbar-card")
      expect(card.style.transformOrigin).toBe("45% 100%")
      const backdrop = card.parentElement?.querySelector(':scope > [data-slot="inbox-backdrop"]')
      expect(backdrop).not.toBeNull()
      expect(card.contains(backdrop ?? null)).toBe(false)
      expect(animateSpy).toHaveBeenCalledWith(
        [
          { transform: "translate3d(0, 14px, 0) scale(0.92)" },
          { transform: "translate3d(0, 0, 0) scale(1)" },
        ],
        expect.objectContaining({ duration: 280, fill: "backwards" }),
      )
      expect(animateSpy).toHaveBeenCalledWith(
        [{ opacity: 0 }, { opacity: 1 }],
        expect.objectContaining({ duration: 140, fill: "backwards" }),
      )
      // Same-commit bindCardRef + useLayoutEffect must fire open morph only once (2 animations: transform + opacity).
      expect(animateSpy).toHaveBeenCalledTimes(2)
      renderer.unmount()
    } finally {
      HTMLElement.prototype.animate = originalAnimate
      rectSpy.mockRestore()
      matchMediaSpy.mockRestore()
    }
  })

  it("checks inline positioner opacity via microtask without getComputedStyle forced layout", async () => {
    const animateSpy = vi.fn(() => ({ cancel: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const originalAnimate = HTMLElement.prototype.animate
    const computedSpy = vi.spyOn(window, "getComputedStyle")
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(createMatchMediaMock(false))
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 8, top: 364, width: 399, height: 524, right: 407, bottom: 888, x: 8, y: 364, toJSON: () => ({}),
    } as DOMRect)
    HTMLElement.prototype.animate = animateSpy as unknown as typeof HTMLElement.prototype.animate
    const host = document.createElement("div")
    host.setAttribute("data-slot", "popover-positioner")
    host.style.opacity = "0"
    document.body.appendChild(host)
    try {
      const renderer = render(
        <UserBarPopover open anchor={{ current: null }} inbox onDismiss={vi.fn()} onEscape={vi.fn()}>
          <div data-testid="inbox-microtask-body">Inbox</div>
        </UserBarPopover>,
        { container: host },
      )
      expect(computedSpy).not.toHaveBeenCalled()
      expect(animateSpy).not.toHaveBeenCalled()
      host.style.opacity = ""
      await act(async () => {
        await Promise.resolve()
      })
      expect(animateSpy).toHaveBeenCalledTimes(2)
      expect(computedSpy).not.toHaveBeenCalled()
      renderer.unmount()
    } finally {
      HTMLElement.prototype.animate = originalAnimate
      computedSpy.mockRestore()
      rectSpy.mockRestore()
      matchMediaSpy.mockRestore()
      host.remove()
    }
  })

  it("cancels desktop Inbox outside-press and Escape while a child overlay or backdrop is open", () => {
    popoverPropsSpy.mockClear()
    const onDismiss = vi.fn()
    const onEscape = vi.fn()
    const dialogOverlay = document.createElement("div")
    dialogOverlay.setAttribute("data-slot", "dialog-overlay")
    const dialogContent = document.createElement("div")
    dialogContent.setAttribute("data-slot", "dialog-content")
    document.body.appendChild(dialogOverlay)
    document.body.appendChild(dialogContent)
    const renderer = render(
      <UserBarPopover open anchor={{ current: null }} inbox onDismiss={onDismiss} onEscape={onEscape}>
        <div data-testid="community-user-bar-extension">
          <button type="button" data-testid="inbox-inner-focus">Inbox</button>
        </div>
      </UserBarPopover>,
    )
    try {
      const innerFocus = renderer.getByTestId("inbox-inner-focus")
      const onOpenChange = popoverPropsSpy.mock.calls.at(-1)?.[0].onOpenChange as (
        open: boolean,
        details: { reason: string; event: Event; cancel: () => void },
      ) => void

      const overlayCancel = vi.fn()
      onOpenChange(false, { reason: "outside-press", event: { target: dialogOverlay } as unknown as Event, cancel: overlayCancel })
      expect(overlayCancel).toHaveBeenCalledOnce()
      expect(onDismiss).not.toHaveBeenCalled()

      const escapeCancel = vi.fn()
      onOpenChange(false, { reason: "escape-key", event: { target: innerFocus } as unknown as Event, cancel: escapeCancel })
      expect(escapeCancel).toHaveBeenCalledOnce()
      expect(onEscape).not.toHaveBeenCalled()

      // Closing/removed child overlay must allow Escape from inside Inbox to dismiss Inbox cleanly
      dialogContent.setAttribute("data-closed", "")
      const escapeWhileClosing = vi.fn()
      onOpenChange(false, { reason: "escape-key", event: { target: innerFocus } as unknown as Event, cancel: escapeWhileClosing })
      expect(escapeWhileClosing).not.toHaveBeenCalled()
      expect(onEscape).toHaveBeenCalledTimes(1)

      dialogContent.remove()
      const escapeAfterClose = vi.fn()
      onOpenChange(false, { reason: "escape-key", event: { target: innerFocus } as unknown as Event, cancel: escapeAfterClose })
      expect(escapeAfterClose).not.toHaveBeenCalled()
      expect(onEscape).toHaveBeenCalledTimes(2)
    } finally {
      renderer.unmount()
      dialogOverlay.remove()
      dialogContent.remove()
    }
  })

  it("handles imperative closes without a DOM event and forwards dismissSuspended to keepOpenOnModalOverlay", () => {
    popoverPropsSpy.mockClear()
    const onDismiss = vi.fn()
    const renderer = render(
      <UserBarPopover open anchor={{ current: null }} inbox onDismiss={onDismiss} onEscape={vi.fn()}>
        <div data-testid="imperative-inbox-body">Inbox</div>
      </UserBarPopover>,
    )
    expect(popoverPropsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ keepOpenOnModalOverlay: false }),
    )
    const onOpenChange = popoverPropsSpy.mock.calls.at(-1)?.[0].onOpenChange as (
      open: boolean,
      details: { reason: string; event?: Event; cancel: () => void },
    ) => void

    const imperativeCancel = vi.fn()
    act(() => {
      onOpenChange(false, { reason: "imperative-action", event: undefined, cancel: imperativeCancel })
    })
    expect(imperativeCancel).not.toHaveBeenCalled()
    expect(onDismiss).toHaveBeenCalledOnce()

    renderer.rerender(
      <UserBarPopover
        open
        anchor={{ current: null }}
        inbox
        dismissSuspended
        onDismiss={onDismiss}
        onEscape={vi.fn()}
      >
        <div data-testid="imperative-inbox-body">Inbox</div>
      </UserBarPopover>,
    )
    expect(popoverPropsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ keepOpenOnModalOverlay: true }),
    )
    renderer.unmount()
  })
})
