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
  let rafQueue: Array<FrameRequestCallback> = []
  let resizeObservers: Array<{ cb: ResizeObserverCallback; targets: Element[]; disconnected: boolean }> = []

  beforeEach(() => {
    rafQueue = []
    resizeObservers = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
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
    const handle = document.createElement("div")
    const mainChild = document.createElement("div")
    shellBody.appendChild(handle)
    shellBody.appendChild(mainChild)
    document.body.appendChild(shellBody)
    const getRectSpy = vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(rect)
    const shellBodyRef = createRef<HTMLDivElement>()
    const resizeHandleRef = createRef<HTMLDivElement>()
    shellBodyRef.current = shellBody
    resizeHandleRef.current = handle
    return { shellBody, handle, mainChild, getRectSpy, shellBodyRef, resizeHandleRef }
  }

  it("lazily caches handle rect on first interaction and skips getBoundingClientRect for subsequent distant clicks", () => {
    const { mainChild, getRectSpy, shellBodyRef, resizeHandleRef } = setupDom()
    const persistDoubleClickReset = vi.fn()
    const setDesktopSidebarResizing = vi.fn()

    const { unmount } = renderHook(() =>
      useDesktopSidebarResizeHandle({
        focused: false,
        breakpoint: "desktop",
        resizeHandleRef,
        shellBodyRef,
        persistDoubleClickReset,
        setDesktopSidebarResizing,
      }),
    )

    expect(resizeObservers).toHaveLength(1)
    expect(resizeObservers[0]!.targets).toHaveLength(2)
    expect(getRectSpy).toHaveBeenCalledTimes(0)
    expect(rafQueue).toHaveLength(0)

    // First distant interaction lazily populates cached rect
    fireEvent.pointerDown(mainChild, { clientX: 600, clientY: 200, pointerType: "mouse" })
    expect(getRectSpy).toHaveBeenCalledTimes(1)

    // Subsequent distant interactions are culled without reading layout
    fireEvent.pointerDown(mainChild, { clientX: 620, clientY: 200, pointerType: "mouse" })
    fireEvent.doubleClick(mainChild, { clientX: 620, clientY: 200 })
    expect(getRectSpy).toHaveBeenCalledTimes(1)
    expect(setDesktopSidebarResizing).not.toHaveBeenCalled()
    expect(persistDoubleClickReset).not.toHaveBeenCalled()

    // Invalidate via ResizeObserver -> next near interaction re-reads handle rect
    resizeObservers[0]!.cb([], {} as ResizeObserver)
    fireEvent.pointerDown(mainChild, { clientX: 248, clientY: 200, pointerType: "mouse" })
    expect(getRectSpy).toHaveBeenCalledTimes(2)
    expect(setDesktopSidebarResizing).toHaveBeenCalledWith(true)

    fireEvent(window, new Event("pointerup"))
    expect(setDesktopSidebarResizing).toHaveBeenCalledWith(false)

    // Touch padding (16px) hits at 258px
    fireEvent.pointerDown(mainChild, { clientX: 258, clientY: 200, pointerType: "touch" })
    expect(setDesktopSidebarResizing).toHaveBeenLastCalledWith(true)
    fireEvent(window, new Event("blur"))
    expect(setDesktopSidebarResizing).toHaveBeenLastCalledWith(false)

    unmount()
    expect(resizeObservers[0]!.disconnected).toBe(true)
  })

  it("handles direct and near-handle double clicks and keyboard resize timeouts", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const { handle, mainChild, shellBodyRef, resizeHandleRef } = setupDom()
    const persistDoubleClickReset = vi.fn()
    const setDesktopSidebarResizing = vi.fn()

    const { unmount } = renderHook(() =>
      useDesktopSidebarResizeHandle({
        focused: false,
        breakpoint: "desktop",
        resizeHandleRef,
        shellBodyRef,
        persistDoubleClickReset,
        setDesktopSidebarResizing,
      }),
    )

    fireEvent.doubleClick(handle, { clientX: 242, clientY: 100 })
    expect(persistDoubleClickReset).toHaveBeenCalledTimes(1)

    fireEvent.doubleClick(mainChild, { clientX: 250, clientY: 100 })
    expect(persistDoubleClickReset).toHaveBeenCalledTimes(2)

    fireEvent.keyDown(handle, { key: "ArrowRight" })
    expect(setDesktopSidebarResizing).toHaveBeenCalledWith(true)
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(setDesktopSidebarResizing).toHaveBeenLastCalledWith(false)

    fireEvent.keyDown(handle, { key: "Home" })
    fireEvent.blur(handle)
    expect(setDesktopSidebarResizing).toHaveBeenLastCalledWith(false)

    unmount()
  })

  it("skips pointer/keyboard listeners on mobile and skips all listeners when focused", () => {
    const { handle, mainChild, shellBodyRef, resizeHandleRef } = setupDom()
    const persistDoubleClickReset = vi.fn()
    const setDesktopSidebarResizing = vi.fn()

    const { rerender, unmount } = renderHook(
      ({ focused, breakpoint }: { focused: boolean; breakpoint: Breakpoint }) =>
        useDesktopSidebarResizeHandle({
          focused,
          breakpoint,
          resizeHandleRef,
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
