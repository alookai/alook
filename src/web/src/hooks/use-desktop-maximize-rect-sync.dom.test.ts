import { createElement, type ComponentProps } from "react"
import { createPortal } from "react-dom"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook } from "@/test/react-dom-harness"
import { THEME_PORTAL_HOST_ATTR, createThemeScope } from "@/lib/theme/pack-contract"
import { ThemeScopeProvider, usePortalContainer } from "@/lib/theme/theme-scope"
import { useDesktopMaximizeRectSync } from "./use-desktop-maximize-rect-sync"

describe("useDesktopMaximizeRectSync", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.innerHTML = ""
  })

  it("observes body children + portal hosts, ignores chat subtree mutations, coalesces via rAF", async () => {
    const resizeObserve = vi.fn()
    const resizeDisconnect = vi.fn()
    let resizeCallback: ResizeObserverCallback | null = null
    class StubResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb
      }
      observe = resizeObserve
      unobserve = vi.fn()
      disconnect = resizeDisconnect
    }
    vi.stubGlobal("ResizeObserver", StubResizeObserver)
    const observedCalls: Array<{ target: Node; options?: MutationObserverInit }> = []
    const origObserve = MutationObserver.prototype.observe
    vi.spyOn(MutationObserver.prototype, "observe").mockImplementation(function (
      this: MutationObserver,
      target: Node,
      options?: MutationObserverInit,
    ) {
      observedCalls.push({ target, options })
      return origObserve.call(this, target, options)
    })

    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    const appRoot = document.createElement("div")
    const button = document.createElement("button")
    appRoot.appendChild(button)
    document.body.appendChild(appRoot)

    const rectSpy = vi.spyOn(button, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 10,
      width: 32,
      height: 28,
      right: 132,
      bottom: 38,
      x: 100,
      y: 10,
      toJSON: () => ({}),
    })
    const reportRect = vi.fn()
    const buttonRef = { current: button }

    const { unmount } = renderHook(() =>
      useDesktopMaximizeRectSync({ enabled: true, buttonRef, reportRect }),
    )

    expect(observedCalls).toEqual([
      { target: document.body, options: { childList: true, subtree: false } },
    ])
    expect(resizeObserve).toHaveBeenCalledWith(button)
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(reportRect).toHaveBeenLastCalledWith({ x: 100, y: 10, width: 32, height: 28 })

    // ResizeObserver callback re-measures immediately.
    rectSpy.mockClear()
    act(() => { resizeCallback?.([], {} as ResizeObserver) })
    expect(rectSpy).toHaveBeenCalledTimes(1)

    // Deep subtree mutation inside appRoot must NOT trigger observer or getBoundingClientRect.
    rectSpy.mockClear()
    await act(async () => {
      appRoot.appendChild(document.createElement("span"))
      await Promise.resolve()
    })
    expect(rafQueue).toHaveLength(0)
    expect(rectSpy).not.toHaveBeenCalled()

    // Direct body child overlay opens -> schedules single rAF and reports null.
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    await act(async () => {
      document.body.appendChild(dialog)
      await Promise.resolve()
    })
    expect(rafQueue).toHaveLength(1)
    act(() => { rafQueue.shift()!(16) })
    expect(reportRect).toHaveBeenLastCalledWith(null)

    // Overlay closes -> restores rect on next rAF.
    await act(async () => {
      dialog.remove()
      await Promise.resolve()
    })
    act(() => { rafQueue.shift()!(32) })
    expect(reportRect).toHaveBeenLastCalledWith({ x: 100, y: 10, width: 32, height: 28 })

    // Non-overlay direct body child mutation skips getBoundingClientRect when overlay state is unchanged.
    rectSpy.mockClear()
    const nonOverlay = document.createElement("div")
    await act(async () => {
      document.body.appendChild(nonOverlay)
      await Promise.resolve()
    })
    act(() => { rafQueue.shift()!(40) })
    expect(rectSpy).not.toHaveBeenCalled()

    // Dynamic theme portal host gets a scoped observer covering childList + data-open/role toggles.
    const portalHost = document.createElement("div")
    portalHost.setAttribute(THEME_PORTAL_HOST_ATTR, "server-1")
    await act(async () => {
      document.body.appendChild(portalHost)
      await Promise.resolve()
    })
    act(() => { rafQueue.shift()!(44) })
    expect(observedCalls).toContainEqual({
      target: portalHost,
      options: { childList: true, subtree: true, attributes: true, attributeFilter: ["data-open", "role"] },
    })

    // Child overlay mounted inside portal host suppresses Snap Layout rect.
    const portalDialog = document.createElement("div")
    portalDialog.setAttribute("role", "dialog")
    await act(async () => {
      portalHost.appendChild(portalDialog)
      await Promise.resolve()
    })
    act(() => { rafQueue.shift()!(46) })
    expect(reportRect).toHaveBeenLastCalledWith(null)

    portalDialog.remove()
    await act(async () => { await Promise.resolve() })
    act(() => { rafQueue.shift()!(47) })
    expect(reportRect).toHaveBeenLastCalledWith({ x: 100, y: 10, width: 32, height: 28 })

    // keepMounted popover toggling data-open inside portal host suppresses and restores rect.
    const keepMountedPopover = document.createElement("div")
    keepMountedPopover.setAttribute("data-slot", "popover-content")
    portalHost.appendChild(keepMountedPopover)
    await act(async () => { await Promise.resolve() })
    while (rafQueue.length) act(() => { rafQueue.shift()!(48) })

    keepMountedPopover.setAttribute("data-open", "")
    await act(async () => { await Promise.resolve() })
    act(() => { rafQueue.shift()!(49) })
    expect(reportRect).toHaveBeenLastCalledWith(null)

    keepMountedPopover.removeAttribute("data-open")
    await act(async () => { await Promise.resolve() })
    act(() => { rafQueue.shift()!(50) })
    expect(reportRect).toHaveBeenLastCalledWith({ x: 100, y: 10, width: 32, height: 28 })

    // Removing the portal host cleanly disconnects its scoped observer.
    portalHost.remove()
    await act(async () => { await Promise.resolve() })
    while (rafQueue.length) act(() => { rafQueue.shift()!(51) })

    // Window resize re-measures immediately; zero-sized rect reports null.
    rectSpy.mockClear()
    act(() => { window.dispatchEvent(new Event("resize")) })
    expect(rectSpy).toHaveBeenCalledTimes(1)

    rectSpy.mockReturnValueOnce({
      left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
    })
    act(() => { window.dispatchEvent(new Event("resize")) })
    expect(reportRect).toHaveBeenLastCalledWith(null)

    // Disconnected button reports null without measuring.
    button.remove()
    act(() => { window.dispatchEvent(new Event("resize")) })
    expect(reportRect).toHaveBeenLastCalledWith(null)

    // Pending overlay rAF is cancelled cleanly on unmount.
    await act(async () => {
      document.body.appendChild(document.createElement("div"))
      await Promise.resolve()
    })
    unmount()
    expect(resizeDisconnect).toHaveBeenCalledOnce()
    expect(window.cancelAnimationFrame).toHaveBeenCalled()
    expect(reportRect).toHaveBeenLastCalledWith(null)
  })

  it("suppresses and restores rect when a modal portals into a real ThemeScopeProvider host", async () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    const button = document.createElement("button")
    document.body.appendChild(button)
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({
      left: 240,
      top: 12,
      width: 36,
      height: 28,
      right: 276,
      bottom: 40,
      x: 240,
      y: 12,
      toJSON: () => ({}),
    })

    const reportRect = vi.fn()
    const buttonRef = { current: button }
    const scope = createThemeScope({ scopeId: "srv-1", packId: "technostalgia", mode: "light" })

    function ScopedModal({ open }: { open: boolean }) {
      const container = usePortalContainer()
      if (!open || !container) return null
      return createPortal(createElement("div", { role: "dialog" }, "Scoped Modal"), container)
    }

    function Harness({ open }: { open: boolean }) {
      useDesktopMaximizeRectSync({ enabled: true, buttonRef, reportRect })
      const providerProps: ComponentProps<typeof ThemeScopeProvider> = {
        scope,
        children: createElement(ScopedModal, { open }),
      }
      return createElement(ThemeScopeProvider, providerProps)
    }

    const view = render(createElement(Harness, { open: false }))
    const mountedHost = document.body.querySelector(`[${THEME_PORTAL_HOST_ATTR}="srv-1"]`)
    expect(mountedHost).not.toBeNull()
    expect(reportRect).toHaveBeenLastCalledWith({ x: 240, y: 12, width: 36, height: 28 })

    // Open modal inside the real ThemeScopeProvider portal host -> suppresses Snap Layout rect.
    await act(async () => {
      view.rerender(createElement(Harness, { open: true }))
      await Promise.resolve()
    })
    expect(mountedHost?.querySelector('[role="dialog"]')).not.toBeNull()
    expect(rafQueue.length).toBeGreaterThan(0)
    while (rafQueue.length) act(() => { rafQueue.shift()!(16) })
    expect(reportRect).toHaveBeenLastCalledWith(null)

    // Close modal -> restores Snap Layout rect.
    await act(async () => {
      view.rerender(createElement(Harness, { open: false }))
      await Promise.resolve()
    })
    expect(mountedHost?.querySelector('[role="dialog"]')).toBeNull()
    expect(rafQueue.length).toBeGreaterThan(0)
    while (rafQueue.length) act(() => { rafQueue.shift()!(32) })
    expect(reportRect).toHaveBeenLastCalledWith({ x: 240, y: 12, width: 36, height: 28 })

    view.unmount()
  })
})
