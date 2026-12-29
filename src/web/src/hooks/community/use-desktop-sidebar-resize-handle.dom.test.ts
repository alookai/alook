import { createRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, renderHook } from "@/test/react-dom-harness"
import type { Breakpoint } from "@/hooks/use-mobile"
import { useDesktopSidebarResizeHandle } from "./use-desktop-sidebar-resize-handle"

function makeRect(left: number, right: number, top = 0, bottom = 800): DOMRect {
  return {
    x: left,
    y: top,
    left,
    right,
    top,
    bottom,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({}),
  }
}

describe("useDesktopSidebarResizeHandle", () => {
  let resizeObservers: Array<{ cb: ResizeObserverCallback; targets: Element[]; disconnected: boolean }> = []

  beforeEach(() => {
    resizeObservers = []
    vi.stubGlobal(
      "ResizeObserver",
      class {
        entry: { cb: ResizeObserverCallback; targets: Element[]; disconnected: boolean }
        constructor(cb: ResizeObserverCallback) {
          this.entry = { cb, targets: [], disconnected: false }
          resizeObservers.push(this.entry)
        }
        observe(el: Element) {
          this.entry.targets.push(el)
        }
        unobserve() {}
        disconnect() {
          this.entry.disconnected = true
        }
      },
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.innerHTML = ""
  })

  function setupDom(rect: DOMRect = makeRect(240, 244, 0, 800)) {
    const shellBody = document.createElement("div")
    const sidebarPanel = document.createElement("div")
    const handle = document.createElement("div")
    const mainChild = document.createElement("div")
    shellBody.appendChild(sidebarPanel)
    shellBody.appendChild(handle)
    shellBody.appendChild(mainChild)
    document.body.appendChild(shellBody)
    const getRectSpy = vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(rect)
    const shellBodyRef = createRef<HTMLDivElement>()
    const sidebarPanelRef = createRef<HTMLDivElement>()
    const resizeHandleRef = createRef<HTMLDivElement>()
    shellBodyRef.current = shellBody
    sidebarPanelRef.current = sidebarPanel
    resizeHandleRef.current = handle
    return { shellBody, sidebarPanel, handle, mainChild, getRectSpy, shellBodyRef, sidebarPanelRef, resizeHandleRef }
  }

  it("observes sidebarPanelRef so panel width changes invalidate cached handle X for drag-lock and dblclick", () => {
    const {
      sidebarPanel,
      shellBody,
      mainChild,
      getRectSpy,
      shellBodyRef,
      sidebarPanelRef,
      resizeHandleRef,
    } = setupDom(makeRect(240, 244, 0, 800))
    const persistDoubleClickReset = vi.fn()
    const setDesktopSidebarResizing = vi.fn()

    const { unmount } = renderHook(() =>
      useDesktopSidebarResizeHandle({
        focused: false,
        breakpoint: "desktop",
        resizeHandleRef,
        sidebarPanelRef,
        shellBodyRef,
        persistDoubleClickReset,
        setDesktopSidebarResizing,
      }),
    )

    expect(resizeObservers).toHaveLength(1)
    expect(resizeObservers[0]!.targets).toEqual([sidebarPanel, shellBody])
    expect(getRectSpy).toHaveBeenCalledTimes(0)

    // First distant interaction caches handle rect at x=240..244
    fireEvent.pointerDown(mainChild, { clientX: 600, clientY: 200, pointerType: "mouse" })
    expect(getRectSpy).toHaveBeenCalledTimes(1)

    // Subsequent distant clicks/dblclicks (both X and Y outside coarse bounds) skip getBoundingClientRect()
    fireEvent.pointerDown(mainChild, { clientX: 620, clientY: 200, pointerType: "mouse" })
    fireEvent.pointerDown(mainChild, { clientX: 242, clientY: 900, pointerType: "mouse" })
    fireEvent.doubleClick(mainChild, { clientX: 620, clientY: 200 })
    expect(getRectSpy).toHaveBeenCalledTimes(1)
    expect(setDesktopSidebarResizing).not.toHaveBeenCalled()
    expect(persistDoubleClickReset).not.toHaveBeenCalled()

    // Sidebar panel resizes (handle moves from x=240..244 to x=360..364)
    getRectSpy.mockReturnValue(makeRect(360, 364, 0, 800))
    resizeObservers[0]!.cb([], {} as ResizeObserver)

    // Near-handle pointerdown and dblclick at the NEW x=366..368 must hit cleanly
    fireEvent.pointerDown(mainChild, { clientX: 368, clientY: 200, pointerType: "mouse" })
    expect(getRectSpy).toHaveBeenCalledTimes(2)
    expect(setDesktopSidebarResizing).toHaveBeenCalledWith(true)
    fireEvent(window, new Event("pointerup"))
    expect(setDesktopSidebarResizing).toHaveBeenCalledWith(false)

    fireEvent.doubleClick(mainChild, { clientX: 370, clientY: 200 })
    expect(persistDoubleClickReset).toHaveBeenCalledTimes(1)

    // Touch padding (16px) hits at 378px
    fireEvent.pointerDown(mainChild, { clientX: 378, clientY: 200, pointerType: "touch" })
    expect(setDesktopSidebarResizing).toHaveBeenLastCalledWith(true)
    fireEvent(window, new Event("blur"))
    expect(setDesktopSidebarResizing).toHaveBeenLastCalledWith(false)

    unmount()
    expect(resizeObservers[0]!.disconnected).toBe(true)
  })

  it("handles direct clicks, hidden handle (height=0), non-arrow keys, and repeated keyboard resize timers", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const {
      handle,
      mainChild,
      getRectSpy,
      shellBodyRef,
      sidebarPanelRef,
      resizeHandleRef,
    } = setupDom()
    const persistDoubleClickReset = vi.fn()
    const setDesktopSidebarResizing = vi.fn()

    const { unmount } = renderHook(() =>
      useDesktopSidebarResizeHandle({
        focused: false,
        breakpoint: "desktop",
        resizeHandleRef,
        sidebarPanelRef,
        shellBodyRef,
        persistDoubleClickReset,
        setDesktopSidebarResizing,
      }),
    )

    fireEvent.doubleClick(handle, { clientX: 242, clientY: 100 })
    expect(persistDoubleClickReset).toHaveBeenCalledTimes(1)

    // Non-resize key does not trigger resizing state
    fireEvent.keyDown(handle, { key: "Enter" })
    expect(setDesktopSidebarResizing).not.toHaveBeenCalled()

    // Repeated resize keys reset the pending 150ms timer
    fireEvent.keyDown(handle, { key: "ArrowRight" })
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(setDesktopSidebarResizing).toHaveBeenCalledWith(true)
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(setDesktopSidebarResizing).toHaveBeenLastCalledWith(false)

    fireEvent.keyDown(handle, { key: "Home" })
    fireEvent.blur(handle)
    expect(setDesktopSidebarResizing).toHaveBeenLastCalledWith(false)

    // Zero-height handle is ignored without caching
    getRectSpy.mockReturnValue(makeRect(240, 244, 0, 0))
    fireEvent.pointerDown(mainChild, { clientX: 242, clientY: 0, pointerType: "mouse" })
    expect(setDesktopSidebarResizing).toHaveBeenLastCalledWith(false)

    unmount()
  })

  it("skips pointer/keyboard listeners on mobile and skips all listeners when focused", () => {
    const {
      handle,
      mainChild,
      shellBodyRef,
      sidebarPanelRef,
      resizeHandleRef,
    } = setupDom()
    const persistDoubleClickReset = vi.fn()
    const setDesktopSidebarResizing = vi.fn()

    const { rerender, unmount } = renderHook(
      ({ focused, breakpoint }: { focused: boolean; breakpoint: Breakpoint }) =>
        useDesktopSidebarResizeHandle({
          focused,
          breakpoint,
          resizeHandleRef,
          sidebarPanelRef,
          shellBodyRef,
          persistDoubleClickReset,
          setDesktopSidebarResizing,
        }),
      { initialProps: { focused: false, breakpoint: "mobile" as Breakpoint } },
    )

    fireEvent.pointerDown(handle, { clientX: 242, clientY: 100 })
    expect(setDesktopSidebarResizing).not.toHaveBeenCalled()
    fireEvent.doubleClick(mainChild, { clientX: 250, clientY: 100 })
    expect(persistDoubleClickReset).toHaveBeenCalledTimes(1)

    rerender({ focused: true, breakpoint: "desktop" })
    fireEvent.doubleClick(handle, { clientX: 242, clientY: 100 })
    expect(persistDoubleClickReset).toHaveBeenCalledTimes(1)
    unmount()
  })
})
