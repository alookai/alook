import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, mockElementGeometry, render, screen, waitFor } from "@/test/react-dom-harness"
import { SwipeRoot, SwipePortal, SwipeViewport, SwipePopup, SwipeTitle, useCancelActiveSwipe } from "./swipe-container"
import { canStartSwipe, hasHorizontalScrollableAncestor, isSystemSwipeStart } from "./swipe-gesture-policy"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "./context-menu"
import { Dialog, DialogContent, DialogTitle } from "./dialog"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { requestNativeBack } from "./native-back-layer"

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }))

const hitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint")
const nativeBridge = Object.getOwnPropertyDescriptor(window, "__alookNativeBridge")
const runtimeDescriptor = Object.getOwnPropertyDescriptor(window, "__ALOOK_NATIVE_RUNTIME__")
const tauriBridge = Object.getOwnPropertyDescriptor(window, "__TAURI__")
afterEach(() => {
  vi.restoreAllMocks()
  for (const [key, descriptor] of [
    ["__alookNativeBridge", nativeBridge],
    ["__ALOOK_NATIVE_RUNTIME__", runtimeDescriptor],
    ["__TAURI__", tauriBridge],
  ] as const) {
    if (descriptor) Object.defineProperty(window, key, descriptor)
    else Reflect.deleteProperty(window, key)
  }
  if (hitTest) Object.defineProperty(document, "elementFromPoint", hitTest)
  else Reflect.deleteProperty(document, "elementFromPoint")
})

function Fixture({ changed, accept = true, direction = "right", kind = "page" }: { changed: (open: boolean) => void; accept?: boolean; direction?: "right" | "down"; kind?: "page" | "overlay" }) {
  const [open, setOpen] = useState(true)
  return <SwipeRoot kind={kind} open={open} swipeDirection={direction} onOpenChange={(next) => { changed(next); if (accept) setOpen(next) }}>
    <SwipePortal><SwipeViewport><SwipePopup data-testid="swipe-popup">
      <SwipeTitle>Detail</SwipeTitle>
      <div data-testid="swipe-start">Drag here</div>
      <button>Keep button</button><input aria-label="Draft" />
      <div data-base-ui-swipe-ignore="" data-testid="reply-row">Reply gesture</div>
    </SwipePopup></SwipeViewport></SwipePortal>
  </SwipeRoot>
}

function touch(target: Element, type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", x: number, y = 100, timeStamp?: number) {
  const point = { clientX: x, clientY: y, identifier: 0, target }
  const event = new Event(type.toLowerCase(), { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    touches: { value: type === "touchEnd" || type === "touchCancel" ? [] : [point] },
    changedTouches: { value: [point] },
    ...(timeStamp === undefined ? {} : { timeStamp: { value: timeStamp } }),
  })
  fireEvent(target, event)
}

function pointer(target: Element, type: "pointerdown" | "pointerup" | "pointercancel", x: number, y = 100, primary = true) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    pointerType: { value: "touch" }, pointerId: { value: primary ? 1 : 2 }, isPrimary: { value: primary },
    clientX: { value: x }, clientY: { value: y }, button: { value: 0 }, buttons: { value: type === "pointerdown" ? 1 : 0 },
  })
  fireEvent(target, event)
}

describe("shared Drawer interaction", () => {
  it.each(["page", "overlay"] as const)("preserves rejected-control touch propagation for %s ownership", (kind) => {
    const types = ["pointerdown", "touchstart", "pointerup", "touchend"]
    const events: Event[] = []
    const observed = (event: Event) => { events.push(event) }
    for (const type of types) window.addEventListener(type, observed)
    try {
      const changed = vi.fn()
      render(<Fixture changed={changed} kind={kind} />)
      for (const target of [screen.getByRole("button"), screen.getByRole("textbox"), screen.getByTestId("reply-row")]) {
        events.length = 0
        pointer(target, "pointerdown", 35, 33)
        touch(target, "touchStart", 35, 33)
        pointer(target, "pointerup", 35, 33)
        touch(target, "touchEnd", 35, 33)
        expect(events.map(event => event.type)).toEqual(types)
        expect(events.every(event => !event.defaultPrevented)).toBe(true)
        expect(screen.getByTestId("swipe-popup")).toHaveAttribute("data-open")
        expect(screen.getByTestId("swipe-popup")).not.toHaveAttribute("data-swiping")
      }
      expect(changed).not.toHaveBeenCalled()
    } finally {
      for (const type of types) window.removeEventListener(type, observed)
    }
  })

  it("isolates a portaled overlay from an ancestor page swipe while keeping document drag listeners working", async () => {
    const pageChanged = vi.fn()
    const overlayChanged = vi.fn()
    const docTypes = ["pointermove", "pointerup", "touchmove", "touchend"] as const
    const observedDoc: string[] = []
    const onDocEvent = (event: Event) => { observedDoc.push(event.type) }
    for (const type of docTypes) document.addEventListener(type, onDocEvent)

    render(
      <SwipeRoot kind="page" open onOpenChange={pageChanged}>
        <SwipePortal>
          <SwipeViewport data-testid="page-viewport">
            <SwipePopup data-testid="page-popup">
              <SwipeTitle>Page</SwipeTitle>
              <SwipeRoot kind="overlay" open onOpenChange={overlayChanged}>
                <SwipePortal>
                  <SwipeViewport data-testid="overlay-viewport">
                    <SwipePopup data-testid="overlay-popup">
                      <SwipeTitle>Overlay</SwipeTitle>
                      <div data-testid="overlay-drag-area">Overlay body</div>
                      <div data-base-ui-swipe-ignore="" data-testid="overlay-control">Control</div>
                    </SwipePopup>
                  </SwipeViewport>
                </SwipePortal>
              </SwipeRoot>
            </SwipePopup>
          </SwipeViewport>
        </SwipePortal>
      </SwipeRoot>,
    )

    const pagePopup = screen.getByTestId("page-popup")
    const overlayPopup = screen.getByTestId("overlay-popup")
    const overlayControl = screen.getByTestId("overlay-control")
    const overlayArea = screen.getByTestId("overlay-drag-area")
    const restorePage = mockElementGeometry(pagePopup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })
    const restoreOverlay = mockElementGeometry(overlayPopup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })

    try {
      Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => overlayControl })
      pointer(overlayControl, "pointerdown", 40, 100)
      const moveEvent = new Event("pointermove", { bubbles: true, cancelable: true })
      Object.defineProperties(moveEvent, {
        pointerType: { value: "touch" }, pointerId: { value: 1 }, isPrimary: { value: true },
        clientX: { value: 240 }, clientY: { value: 100 }, button: { value: 0 }, buttons: { value: 1 },
      })
      fireEvent(overlayControl, moveEvent)
      pointer(overlayControl, "pointerup", 240, 100)
      touch(overlayControl, "touchStart", 40, 100)
      touch(overlayControl, "touchMove", 240, 100)
      touch(overlayControl, "touchEnd", 240, 100)

      expect(observedDoc).toEqual(["pointermove", "pointerup", "touchmove", "touchend"])
      expect(overlayPopup).not.toHaveAttribute("data-swiping")
      expect(pagePopup).not.toHaveAttribute("data-swiping")
      expect(overlayChanged).not.toHaveBeenCalled()
      expect(pageChanged).not.toHaveBeenCalled()

      Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => overlayArea })
      touch(overlayArea, "touchStart", 40, 100)
      touch(overlayArea, "touchMove", 160, 100)
      touch(overlayArea, "touchMove", 360, 100)
      touch(overlayArea, "touchEnd", 360, 100)

      await waitFor(() => expect(overlayChanged).toHaveBeenCalledOnce())
      expect(overlayChanged.mock.calls[0]?.[0]).toBe(false)
      expect(pagePopup).not.toHaveAttribute("data-swiping")
      expect(pageChanged).not.toHaveBeenCalled()
    } finally {
      restoreOverlay()
      restorePage()
      for (const type of docTypes) document.removeEventListener(type, onDocEvent)
    }
  })

  it.each(["second touch", "native cancel"] as const)("retains admitted page ownership through the %s tail", async (reason) => {
    const types = ["pointerdown", "touchstart", "touchmove", "pointerup", "touchend", "pointercancel", "touchcancel"]
    const observed = vi.fn()
    for (const type of types) window.addEventListener(type, observed)
    const changed = vi.fn()
    render(<Fixture changed={changed} />)
    const area = screen.getByTestId("swipe-start"), popup = screen.getByTestId("swipe-popup")
    const restore = mockElementGeometry(popup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => area })
    try {
      pointer(area, "pointerdown", 35)
      touch(area, "touchStart", 35)
      touch(area, "touchMove", 80)
      touch(area, "touchMove", 160)
      await waitFor(() => expect(popup).toHaveAttribute("data-swiping"))
      if (reason === "second touch") {
        const first = { clientX: 160, clientY: 100, identifier: 0, target: area }
        const second = { clientX: 170, clientY: 100, identifier: 1, target: area }
        pointer(area, "pointerdown", 170, 100, false)
        fireEvent.touchStart(area, { touches: [first, second], changedTouches: [second] })
        pointer(area, "pointerup", 160)
        fireEvent.touchEnd(area, { touches: [second], changedTouches: [first] })
        pointer(area, "pointerup", 170, 100, false)
        touch(area, "touchEnd", 170)
      } else {
        pointer(area, "pointercancel", 160)
        touch(area, "touchCancel", 160)
      }
      await waitFor(() => expect(popup).not.toHaveAttribute("data-swiping"))
      expect(popup).toHaveAttribute("data-open")
      expect(changed).not.toHaveBeenCalled()
      expect(observed).not.toHaveBeenCalled()
      const button = screen.getByRole("button", { name: "Keep button" })
      pointer(button, "pointerdown", 35, 33)
      touch(button, "touchStart", 35, 33)
      pointer(button, "pointerup", 35, 33)
      touch(button, "touchEnd", 35, 33)
      expect(observed.mock.calls.map(([event]) => event.type)).toEqual(["pointerdown", "touchstart", "pointerup", "touchend"])
      expect(observed.mock.calls.every(([event]) => !event.defaultPrevented)).toBe(true)
    } finally {
      restore()
      for (const type of types) window.removeEventListener(type, observed)
    }
  })

  it("preserves click and context-menu propagation to their existing owners", () => {
    const click = vi.fn(), context = vi.fn()
    document.addEventListener("click", click)
    document.addEventListener("contextmenu", context)
    try {
      render(<Fixture changed={vi.fn()} />)
      const button = screen.getByRole("button", { name: "Keep button" })
      fireEvent.click(button)
      fireEvent.contextMenu(button)
      expect(click).toHaveBeenCalledOnce()
      expect(context).toHaveBeenCalledOnce()
    } finally {
      document.removeEventListener("click", click)
      document.removeEventListener("contextmenu", context)
    }
  })
  it("retires background modal visibility and Back ownership while retaining its owner state", async () => {
    const changed = vi.fn()
    const node = (active: boolean) => <ConversationActivityContext value={active}>
      <Dialog open onOpenChange={changed}><DialogContent data-testid="retained-dialog"><DialogTitle>Parent panel</DialogTitle></DialogContent></Dialog>
    </ConversationActivityContext>
    const view = render(node(true))
    const popup = screen.getByTestId("retained-dialog")
    expect(popup).toHaveAttribute("data-open")
    view.rerender(node(false))
    expect(popup).toHaveAttribute("hidden")
    expect(popup).toHaveAttribute("data-closed")
    expect(requestNativeBack(document)).toBe("none")
    expect(changed).not.toHaveBeenCalled()
    view.rerender(node(true))
    await waitFor(() => expect(screen.getByTestId("retained-dialog")).toHaveAttribute("data-open"))
  })
  it("restores a slow below-threshold release without changing controlled state", async () => {
    const changed = vi.fn()
    render(<Fixture changed={changed} />)
    const popup = screen.getByTestId("swipe-popup"), area = screen.getByTestId("swipe-start")
    const restore = mockElementGeometry(popup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => area })
    touch(area, "touchStart", 80, 100, 100)
    touch(area, "touchMove", 170, 100, 300)
    touch(area, "touchMove", 190, 100, 1000)
    touch(area, "touchEnd", 190, 100, 1400)
    await waitFor(() => expect(popup).not.toHaveAttribute("data-swiping"))
    expect(popup).toHaveAttribute("data-open")
    expect(changed).not.toHaveBeenCalled()
    restore()
  })

  it.each([true, false])("accepts one release or restores a rejected controlled close (accept=%s)", async (accept) => {
    const changed = vi.fn()
    render(<Fixture changed={changed} accept={accept} />)
    const popup = screen.getByTestId("swipe-popup"), area = screen.getByTestId("swipe-start")
    const restore = mockElementGeometry(popup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => area })
    touch(area, "touchStart", 80)
    touch(area, "touchMove", 170)
    touch(area, "touchMove", 360)
    touch(area, "touchEnd", 360)
    expect(changed).toHaveBeenCalledExactlyOnceWith(false)
    await waitFor(() => expect(popup).toHaveAttribute(accept ? "data-closed" : "data-open"))
    if (!accept) await waitFor(() => expect(popup).not.toHaveAttribute("data-ending-style"))
    restore()
  })

  it("follows its vertical placement and cancels when a second touch takes ownership", async () => {
    const changed = vi.fn()
    render(<Fixture changed={changed} direction="down" />)
    const popup = screen.getByTestId("swipe-popup"), area = screen.getByTestId("swipe-start")
    const restore = mockElementGeometry(popup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => area })
    touch(area, "touchStart", 80, 120)
    touch(area, "touchMove", 80, 170)
    touch(area, "touchMove", 80, 220)
    expect(popup.style.transform).toContain("50px")
    fireEvent.touchMove(area, { touches: [
      { clientX: 80, clientY: 260, identifier: 0, target: area },
      { clientX: 170, clientY: 260, identifier: 1, target: area },
    ] })
    await waitFor(() => expect(popup).not.toHaveAttribute("data-swiping"))
    expect(changed).not.toHaveBeenCalled()
    expect(popup).toHaveAttribute("data-open")
    restore()
  })
  it("follows a permitted touch and cancels without requesting close", async () => {
    const changed = vi.fn()
    render(<Fixture changed={changed} />)
    const popup = await screen.findByTestId("swipe-popup")
    const restore = mockElementGeometry(popup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })
    const area = screen.getByTestId("swipe-start")
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => area })
    touch(area, "touchStart", 80)
    touch(area, "touchMove", 170)
    await waitFor(() => { expect(popup).toHaveAttribute("data-swiping") })
    touch(area, "touchMove", 220)
    expect(popup.style.transform).toContain("50px")
    touch(area, "touchCancel", 220)
    await waitFor(() => { expect(popup).not.toHaveAttribute("data-swiping") })
    expect(changed).not.toHaveBeenCalled()
    expect(screen.getByTestId("swipe-popup")).toHaveAttribute("data-open")
    restore()
  })

  it("leaves touch buttons, inputs, reply rows and reserved edges outside drawer admission", async () => {
    const changed = vi.fn()
    render(<Fixture changed={changed} />)
    const popup = await screen.findByTestId("swipe-popup")
    const restore = mockElementGeometry(popup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })
    for (const target of [screen.getByRole("button"), screen.getByRole("textbox"), screen.getByTestId("reply-row")]) {
      touch(target, "touchStart", 120)
      touch(target, "touchMove", 290)
      touch(target, "touchEnd", 290)
      expect(popup).not.toHaveAttribute("data-swiping")
    }
    const area = screen.getByTestId("swipe-start")
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android WebView")
    Object.defineProperty(window, "__alookNativeBridge", { configurable: true, value: { getSystemGestureRegion: () => ({ left: 24, right: 24, width: 390 }) } })
    touch(area, "touchStart", 8)
    touch(area, "touchMove", 290)
    touch(area, "touchEnd", 290)
    expect(changed).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "retained draft" } })
    expect(screen.getByRole("textbox")).toHaveValue("retained draft")
    restore()
  })

  it("uses current native system edges in CSS pixels, with a separate application start strip", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android WebView")
    let region = { left: 48, right: 72, width: 780 }
    Object.defineProperty(window, "__alookNativeBridge", { configurable: true, value: { getSystemGestureRegion: () => region } })
    const root = document.createElement("div"), target = document.createElement("span")
    root.appendChild(target); document.body.appendChild(root)
    const restore = mockElementGeometry(document.documentElement, { clientWidth: 390, clientHeight: 844 })
    const start = { target, root, enabled: true, kind: "page" as const, pointerType: "touch", y: 100 }
    try {
      expect(canStartSwipe({ ...start, x: 23 })).toBe(false)
      expect(canStartSwipe({ ...start, x: 24 })).toBe(true)
      expect(canStartSwipe({ ...start, x: 120 })).toBe(true)
      expect(canStartSwipe({ ...start, x: 121 })).toBe(false)
      region = { left: 96, right: 0, width: 780 }
      expect(canStartSwipe({ ...start, x: 24 })).toBe(false)
      expect(canStartSwipe({ ...start, x: 48 })).toBe(true)
      region = { left: 0, right: 0, width: 780 }
      expect(canStartSwipe({ ...start, x: 0 })).toBe(true)
      expect(canStartSwipe({ ...start, x: 97 })).toBe(false)
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone")
      region = { left: 96, right: 96, width: 780 }
      expect(canStartSwipe({ ...start, x: 0 })).toBe(true)
      expect(canStartSwipe({ ...start, x: 96 })).toBe(true)
      expect(canStartSwipe({ ...start, x: 97 })).toBe(false)
    } finally { restore(); root.remove() }
  })

  it("limits navigation-row admission to the owning page and preserves outer control ownership", () => {
    const root = document.createElement("div"), row = document.createElement("div"), target = document.createElement("span")
    row.setAttribute("role", "button")
    row.appendChild(target); root.appendChild(row); document.body.appendChild(root)
    const start = { target, root, x: 40, y: 100, enabled: true, pointerType: "touch", kind: "page" as const }
    const outer = document.createElement("button")
    try {
      expect(canStartSwipe(start)).toBe(false)
      row.setAttribute("data-page-swipe-navigation-row", "")
      expect(canStartSwipe(start)).toBe(true)
      expect(canStartSwipe({ ...start, kind: "overlay" })).toBe(false)
      expect(canStartSwipe({ ...start, root: document.createElement("div") })).toBe(false)
      document.body.appendChild(outer); outer.appendChild(root)
      expect(canStartSwipe(start)).toBe(false)
    } finally { root.remove(); outer.remove() }
  })

  it.each([
    '<button><span>Action</span></button>', '<a href="/post"><span>Link</span></a>',
    '<input aria-label="Edit">', '<div contenteditable="true"><span>Edit</span></div>',
    '<div draggable="true"><span>Drag</span></div>', '<div data-swipe-ignore><span>Own gesture</span></div>',
  ])("keeps nested owners inside an opted-in navigation row (%s)", html => {
    const root = document.createElement("div"), row = document.createElement("div")
    row.setAttribute("role", "link"); row.setAttribute("data-page-swipe-navigation-row", "")
    row.innerHTML = html; root.appendChild(row); document.body.appendChild(root)
    const target = row.querySelector("span") ?? row.firstElementChild!
    try {
      expect(canStartSwipe({ target, root, x: 40, y: 100, enabled: true, pointerType: "touch", kind: "page" })).toBe(false)
    } finally { root.remove() }
  })

  it("does not use navigation semantics to bypass explicit or horizontal axis owners", () => {
    const root = document.createElement("div"), row = document.createElement("div"), target = document.createElement("span")
    row.setAttribute("role", "button"); row.setAttribute("data-page-swipe-navigation-row", "")
    row.appendChild(target); root.appendChild(row); document.body.appendChild(root)
    const restore = mockElementGeometry(row, { clientWidth: 100, scrollWidth: 300 })
    const start = { target, root, x: 40, y: 100, enabled: true, pointerType: "touch", kind: "page" as const }
    try {
      row.setAttribute("data-swipe-ignore", "")
      expect(canStartSwipe(start)).toBe(false)
      row.removeAttribute("data-swipe-ignore")
      for (const axis of ["", "x", "y"]) {
        row.setAttribute("data-base-ui-swipe-ignore", axis)
        expect(canStartSwipe(start)).toBe(false)
      }
      row.removeAttribute("data-base-ui-swipe-ignore")
      row.style.overflowX = "auto"
      expect(canStartSwipe(start)).toBe(false)
      row.style.overflowX = "visible"
      row.style.overflowY = "auto"
      expect(canStartSwipe(start)).toBe(true)
      expect(canStartSwipe({ ...start, x: 120 })).toBe(false)
      expect(canStartSwipe({ ...start, touches: 2 })).toBe(false)
    } finally { restore(); root.remove() }
  })

  it("does not fabricate native measurements when the Android bridge is unavailable or invalid", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android WebView")
    const root = document.createElement("div"), target = document.createElement("span")
    root.appendChild(target); document.body.appendChild(root)
    const start = { target, root, enabled: true, kind: "page" as const, pointerType: "touch", x: 80, y: 100 }
    try {
      expect(canStartSwipe(start)).toBe(true)
      Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
      expect(canStartSwipe(start)).toBe(false)
      for (const value of [null, "null", "bad json", { left: -1, right: 0, width: 390 }, { left: 200, right: 200, width: 390 }]) {
        Object.defineProperty(window, "__alookNativeBridge", { configurable: true, value: { getSystemGestureRegion: () => value } })
        expect(canStartSwipe(start)).toBe(false)
      }
      Object.defineProperty(window, "__alookNativeBridge", { configurable: true, value: { getSystemGestureRegion: () => { throw new Error("bridge retired") } } })
      expect(canStartSwipe(start)).toBe(false)
    } finally { root.remove() }
  })

  it("yields zoomed content and top/bottom gesture space without borrowing an unhosted document", () => {
    const root = document.createElement("div"), target = document.createElement("span")
    root.appendChild(target); document.body.appendChild(root)
    const restore = mockElementGeometry(document.documentElement, { clientHeight: 844 })
    const viewport = Object.getOwnPropertyDescriptor(window, "visualViewport")
    const scale = { scale: 1 }
    Object.defineProperty(window, "visualViewport", { configurable: true, value: scale })
    const start = { target, root, enabled: true, pointerType: "touch", x: 120 }
    try {
      expect(canStartSwipe({ ...start, y: 24 })).toBe(true)
      expect(canStartSwipe({ ...start, y: 23 })).toBe(false)
      expect(canStartSwipe({ ...start, y: 812 })).toBe(true)
      expect(canStartSwipe({ ...start, y: 813 })).toBe(false)
      scale.scale = 2
      expect(canStartSwipe({ ...start, y: 100 })).toBe(false)
      expect(isSystemSwipeStart(root, 120)).toBe(false)
      expect(isSystemSwipeStart(document.implementation.createHTMLDocument().body, 120)).toBe(false)
    } finally {
      restore(); root.remove()
      if (viewport) Object.defineProperty(window, "visualViewport", viewport)
      else Reflect.deleteProperty(window, "visualViewport")
    }
  })

  it("yields overflow scrollers, multi-touch, selection, and disabled surfaces", () => {
    const root = document.createElement("div"), scroller = document.createElement("div"), target = document.createElement("span")
    root.appendChild(scroller)
    scroller.appendChild(target)
    document.body.appendChild(root)
    scroller.style.overflowX = "auto"
    const restore = mockElementGeometry(scroller, { clientWidth: 100, scrollWidth: 300 })
    const start = { target, root, x: 120, enabled: true, pointerType: "touch" }
    expect(canStartSwipe(start)).toBe(false)
    scroller.style.overflowX = "visible"
    expect(canStartSwipe(start)).toBe(true)
    expect(canStartSwipe({ ...start, touches: 2 })).toBe(false)
    expect(canStartSwipe({ ...start, pointerType: "mouse" })).toBe(false)
    expect(canStartSwipe({ ...start, enabled: false })).toBe(false)
    const selection = document.getSelection()!
    target.textContent = "selected content"
    selection.removeAllRanges()
    const range = document.createRange(); range.selectNodeContents(target); selection.addRange(range)
    expect(selection.toString()).toBe("selected content")
    expect(canStartSwipe(start)).toBe(false)
    selection.removeAllRanges(); restore(); root.remove()
  })

  it("prefers the native runtime platform descriptor over User-Agent and ignores retired AlookNative", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android WebView")
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    const legacy = vi.fn(() => JSON.stringify({ left: 24, right: 24, width: 390 }))
    Object.defineProperty(window, "AlookNative", { configurable: true, value: { getSystemGestureRegion: legacy } })
    const root = document.createElement("div"), target = document.createElement("span")
    root.appendChild(target); document.body.appendChild(root)
    const start = { target, root, enabled: true, kind: "page" as const, pointerType: "touch", x: 80, y: 100 }
    try {
      // Without __alookNativeBridge, retired AlookNative is ignored and Tauri Android fails closed
      expect(canStartSwipe(start)).toBe(false)
      expect(legacy).not.toHaveBeenCalled()
      // Native runtime descriptor identifying iOS overrides spoofed Android User-Agent
      Object.defineProperty(window, "__ALOOK_NATIVE_RUNTIME__", {
        configurable: true,
        value: Object.freeze({ platform: "ios", formFactor: "mobile" }),
      })
      expect(canStartSwipe(start)).toBe(true)
    } finally {
      Reflect.deleteProperty(window, "AlookNative")
      root.remove()
    }
  })

  it("admits cross-axis swipe-ignore and opt-in dismiss chrome on vertical overlay drawers while keeping inputs and blanket ignores protected", () => {
    const root = document.createElement("div")
    const surface = document.createElement("div")
    surface.setAttribute("data-swipe-dismiss-surface", "")
    const deck = document.createElement("div")
    deck.setAttribute("data-base-ui-swipe-ignore", "x")
    const link = document.createElement("a")
    link.href = "#channel"
    const tab = document.createElement("button")
    tab.setAttribute("role", "tab")
    const editable = document.createElement("div")
    editable.setAttribute("contenteditable", "true")
    const blocked = document.createElement("div")
    blocked.setAttribute("data-base-ui-swipe-ignore", "")
    for (const child of [link, tab, editable, blocked]) deck.appendChild(child)
    surface.appendChild(deck)
    root.appendChild(surface)
    document.body.appendChild(root)
    try {
      const verticalOverlay = { root, enabled: true, kind: "overlay" as const, swipeDirection: "down" as const, pointerType: "touch", x: 180, y: 200 }
      expect(canStartSwipe({ ...verticalOverlay, target: link })).toBe(true)
      expect(canStartSwipe({ ...verticalOverlay, target: tab })).toBe(true)
      expect(canStartSwipe({ ...verticalOverlay, target: editable })).toBe(false)
      expect(canStartSwipe({ ...verticalOverlay, target: blocked })).toBe(false)
      // Horizontal overlay still blocks x-axis ignore
      expect(canStartSwipe({ ...verticalOverlay, swipeDirection: "right", target: link })).toBe(false)
      // Without data-swipe-dismiss-surface, buttons/tabs remain rejected
      surface.removeAttribute("data-swipe-dismiss-surface")
      expect(canStartSwipe({ ...verticalOverlay, target: link })).toBe(false)
      expect(canStartSwipe({ ...verticalOverlay, target: tab })).toBe(false)
    } finally {
      root.remove()
    }
  })

  it("detects horizontally scrollable ancestors from Element, SVGElement, and Text targets while respecting boundary", () => {
    const boundary = document.createElement("div")
    const scroller = document.createElement("div")
    scroller.style.overflowX = "auto"
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
    svg.appendChild(path)
    const span = document.createElement("span")
    const textNode = document.createTextNode("wide cell")
    span.appendChild(textNode)
    scroller.appendChild(svg)
    scroller.appendChild(span)
    boundary.appendChild(scroller)
    document.body.appendChild(boundary)
    const restoreScroller = mockElementGeometry(scroller, { clientWidth: 200, scrollWidth: 640 })
    const restoreBoundary = mockElementGeometry(boundary, { clientWidth: 200, scrollWidth: 640 })
    try {
      expect(hasHorizontalScrollableAncestor(span, boundary)).toBe(true)
      expect(hasHorizontalScrollableAncestor(path, boundary)).toBe(true)
      expect(hasHorizontalScrollableAncestor(textNode, boundary)).toBe(true)

      scroller.style.overflowX = "overlay"
      expect(hasHorizontalScrollableAncestor(span, boundary)).toBe(true)

      scroller.style.overflowX = "visible"
      expect(hasHorizontalScrollableAncestor(span, boundary)).toBe(false)

      boundary.style.overflowX = "auto"
      expect(hasHorizontalScrollableAncestor(span, boundary)).toBe(false)
      expect(hasHorizontalScrollableAncestor(span, boundary, { includeBoundary: true })).toBe(true)
    } finally {
      restoreScroller()
      restoreBoundary()
      boundary.remove()
    }
  })

  it("bubbles touchstart from nested ContextMenuTriggers to SwipeViewport while isolating outer menus and honoring caller stopPropagation", async () => {
    vi.useFakeTimers()
    const pageChanged = vi.fn()
    const outerOpened = vi.fn()
    const innerOpened = vi.fn()
    function NestedContextFixture() {
      const [innerOpen, setInnerOpen] = useState(false)
      return (
        <SwipeRoot kind="page" open onOpenChange={pageChanged}>
          <SwipePortal>
            <SwipeViewport>
              <SwipePopup data-testid="nested-ctx-popup">
                <SwipeTitle>Nested</SwipeTitle>
                <button type="button" data-testid="close-inner-ctx" onClick={() => setInnerOpen(false)}>Close</button>
                <ContextMenu onOpenChange={(next) => { if (next) outerOpened() }}>
                  <ContextMenuTrigger>
                    <ContextMenu open={innerOpen} onOpenChange={(next) => { setInnerOpen(next); if (next) innerOpened() }}>
                      <ContextMenuTrigger>
                        <div data-testid="inner-ctx-target">Inner row</div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>
                        <ContextMenuItem>Inner action</ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <ContextMenuItem>Outer action</ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
                <ContextMenu>
                  <ContextMenuTrigger onTouchStart={(event) => event.stopPropagation()}>
                    <div data-testid="caller-stopped-target">Caller stopped</div>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <ContextMenuItem>Stopped action</ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              </SwipePopup>
            </SwipeViewport>
          </SwipePortal>
        </SwipeRoot>
      )
    }
    const view = render(<NestedContextFixture />)
    const popup = view.getByTestId("nested-ctx-popup")
    const innerTarget = view.getByTestId("inner-ctx-target")
    const stoppedTarget = view.getByTestId("caller-stopped-target")
    const restore = mockElementGeometry(popup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })
    let hitTarget: Element = innerTarget
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => hitTarget })
    try {
      // 1. Long-press on inner nested trigger opens ONLY inner ContextMenu and cancels page swipe.
      touch(innerTarget, "touchStart", 30, 100, 100)
      await act(async () => { await vi.advanceTimersByTimeAsync(550) })
      expect(innerOpened).toHaveBeenCalledOnce()
      expect(outerOpened).not.toHaveBeenCalled()
      touch(innerTarget, "touchMove", 180, 100, 700)
      expect(popup).not.toHaveAttribute("data-swiping")
      touch(innerTarget, "touchEnd", 180, 100, 750)
      expect(pageChanged).not.toHaveBeenCalled()

      fireEvent.click(view.getByTestId("close-inner-ctx"))
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })

      // 2. Caller-provided onTouchStart stopPropagation is still respected.
      hitTarget = stoppedTarget
      touch(stoppedTarget, "touchStart", 30, 100, 1000)
      touch(stoppedTarget, "touchMove", 160, 100, 1100)
      expect(popup).not.toHaveAttribute("data-swiping")
      touch(stoppedTarget, "touchEnd", 160, 100, 1200)
      expect(pageChanged).not.toHaveBeenCalled()

      // 3. Swipe from inner nested ContextMenuTrigger bubbles to SwipeViewport and closes page.
      hitTarget = innerTarget
      touch(innerTarget, "touchStart", 30, 100, 2000)
      touch(innerTarget, "touchMove", 130, 100, 2100)
      touch(innerTarget, "touchMove", 360, 100, 2200)
      touch(innerTarget, "touchEnd", 360, 100, 2300)
      expect(pageChanged).toHaveBeenCalledOnce()
      expect(pageChanged.mock.calls[0][0]).toBe(false)
    } finally {
      vi.useRealTimers()
      restore()
    }
  })

  it("cancels an active downward touch swipe when a nested gesture calls useCancelActiveSwipe", () => {
    const onOpenChange = vi.fn()
    let cancelFn: (() => void) | null = null
    function NestedCancelProbe() {
      const cancelActiveSwipe = useCancelActiveSwipe()
      return (
        <button
          type="button"
          data-testid="nested-swipe-up-target"
          onPointerMove={() => {
            cancelFn = cancelActiveSwipe
            cancelActiveSwipe()
          }}
        >
          Card header
        </button>
      )
    }
    const view = render(
      <SwipeRoot open swipeDirection="down" modal={false} disablePointerDismissal onOpenChange={onOpenChange}>
        <SwipePortal inline>
          <SwipeViewport>
            <SwipePopup data-testid="down-cancel-popup">
              <div data-swipe-dismiss-surface="">
                <NestedCancelProbe />
              </div>
            </SwipePopup>
          </SwipeViewport>
        </SwipePortal>
      </SwipeRoot>,
    )
    const popup = view.getByTestId("down-cancel-popup")
    const target = view.getByTestId("nested-swipe-up-target")
    const restore = mockElementGeometry(popup, { width: 390, height: 500, offsetWidth: 390, offsetHeight: 500, clientWidth: 390, clientHeight: 500 })
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target })
    try {
      // Calling cancelActiveSwipe after a touch sequence starts suppresses outer drawer swiping and dismissal.
      touch(target, "touchStart", 180, 200, 100)
      fireEvent.pointerMove(target, { pointerType: "touch", clientX: 180, clientY: 170 })
      expect(cancelFn).not.toBeNull()
      touch(target, "touchMove", 180, 170, 116)
      expect(popup).not.toHaveAttribute("data-swiping")
      touch(target, "touchMove", 180, 460, 132)
      touch(target, "touchEnd", 180, 460, 148)
      expect(onOpenChange).not.toHaveBeenCalled()

      // Calling cancelActiveSwipe while idle is a safe no-op.
      expect(() => cancelFn?.()).not.toThrow()
    } finally {
      restore()
    }
  })

  it("fast-rejects non-Android page touches outside 96px without layout reads or duplicate touchstart", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone")
    const root = document.createElement("div")
    const target = document.createElement("span")
    root.appendChild(target)
    document.body.appendChild(root)
    const clientWidthSpy = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(390)
    const clientHeightSpy = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(844)
    try {
      expect(canStartSwipe({
        target, root, x: 195, y: 400, enabled: true, pointerType: "touch", kind: "page",
      })).toBe(false)
      expect(canStartSwipe({
        target, root, x: -4, y: 400, enabled: true, pointerType: "touch", kind: "page",
      })).toBe(false)
      expect(clientWidthSpy).not.toHaveBeenCalled()
      expect(clientHeightSpy).not.toHaveBeenCalled()

      const view = render(
        <SwipeRoot kind="page" open onOpenChange={vi.fn()}>
          <SwipePortal inline>
            <SwipeViewport data-testid="page-fast-reject-vp">
              <SwipePopup>
                <div data-testid="page-fast-reject-target">content</div>
              </SwipePopup>
            </SwipeViewport>
          </SwipePortal>
        </SwipeRoot>,
      )
      const content = view.getByTestId("page-fast-reject-target")
      fireEvent.pointerDown(content, { pointerType: "touch", clientX: 195, clientY: 400, isPrimary: true })
      fireEvent.touchStart(content, { touches: [{ clientX: 195, clientY: 400 }] })
      expect(clientWidthSpy).not.toHaveBeenCalled()
      expect(clientHeightSpy).not.toHaveBeenCalled()
      view.unmount()
    } finally {
      clientWidthSpy.mockRestore()
      clientHeightSpy.mockRestore()
      root.remove()
    }
  })

  it("skips swipe touch/pointer listeners on SwipeViewport when swipeEnabled is false while isolating clicks", () => {
    const parentClick = vi.fn()
    const parentContextMenu = vi.fn()
    const changed = vi.fn()
    render(
      <div onClick={parentClick} onContextMenu={parentContextMenu}>
        <SwipeRoot kind="overlay" open swipeEnabled={false} onOpenChange={changed}>
          <SwipePortal>
            <SwipeViewport data-testid="disabled-swipe-vp">
              <SwipePopup>
                <SwipeTitle>Game</SwipeTitle>
                <button type="button" data-testid="game-btn">Play</button>
              </SwipePopup>
            </SwipeViewport>
          </SwipePortal>
        </SwipeRoot>
      </div>,
    )
    const viewport = screen.getByTestId("disabled-swipe-vp")
    const reactPropsKey = Object.keys(viewport).find((k) => k.startsWith("__reactProps$"))
    const reactProps = reactPropsKey
      ? (viewport as unknown as Record<string, Record<string, unknown>>)[reactPropsKey]
      : {}
    expect(reactProps.onTouchStart).toBeUndefined()
    expect(reactProps.onTouchMove).toBeUndefined()
    expect(reactProps.onPointerDown).toBeUndefined()
    expect(reactProps.onPointerMove).toBeUndefined()
    fireEvent.click(screen.getByTestId("game-btn"))
    fireEvent.contextMenu(screen.getByTestId("game-btn"))
    expect(parentClick).not.toHaveBeenCalled()
    expect(parentContextMenu).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
  })

  it("keeps active swipe across inline ref changes and clears data-swiping when swipeEnabled flips false", () => {
    const changed = vi.fn()
    const makeTree = (swipeEnabled: boolean, refCb: (node: HTMLDivElement | null) => void) => (
      <SwipeRoot kind="overlay" open swipeEnabled={swipeEnabled} onOpenChange={changed}>
        <SwipePortal>
          <SwipeViewport data-testid="dynamic-swipe-vp" ref={refCb}>
            <SwipePopup data-testid="dynamic-swipe-popup">
              <SwipeTitle>Dynamic</SwipeTitle>
              <div data-testid="dynamic-swipe-body">drag me</div>
            </SwipePopup>
          </SwipeViewport>
        </SwipePortal>
      </SwipeRoot>
    )
    const view = render(makeTree(true, () => {}))
    const popup = screen.getByTestId("dynamic-swipe-popup")
    const body = screen.getByTestId("dynamic-swipe-body")
    const restoreGeom = mockElementGeometry(popup, { width: 320, height: 600 })
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => body })
    try {
      touch(body, "touchStart", 40, 100)
      touch(body, "touchMove", 160, 100)
      expect(popup).toHaveAttribute("data-swiping")

      // Passing a fresh inline ref callback mid-swipe while enabled stays true must NOT cancel the gesture
      view.rerender(makeTree(true, () => {}))
      expect(popup).toHaveAttribute("data-swiping")

      // Flipping swipeEnabled to false mid-swipe clears data-swiping and detaches touch handlers
      view.rerender(makeTree(false, () => {}))
      expect(popup).not.toHaveAttribute("data-swiping")
      const viewport = screen.getByTestId("dynamic-swipe-vp")
      const reactPropsKey = Object.keys(viewport).find((k) => k.startsWith("__reactProps$"))
      const reactProps = reactPropsKey
        ? (viewport as unknown as Record<string, Record<string, unknown>>)[reactPropsKey]
        : {}
      expect(reactProps.onTouchStart).toBeUndefined()
      expect(reactProps.onTouchMove).toBeUndefined()
      expect(changed).not.toHaveBeenCalled()
    } finally {
      restoreGeom()
      view.unmount()
    }
  })
})
