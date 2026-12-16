import { describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { createStaticDesktopChromeAdapter, createTauriDesktopChromeAdapter } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import { useDesktopWindowChrome } from "./use-desktop-window-chrome"
import { useSafeAreaBoundary } from "./use-safe-area-boundary"

describe("useDesktopWindowChrome + useSafeAreaBoundary integration", () => {
  it("publishes macOS caption changes through zoom, fullscreen and restore", () => {
    const events = new EventTarget()
    const insets = {
      top: 32,
      right: 0,
      bottom: 0,
      left: 0,
      viewportWidth: 1200,
      viewportHeight: 800,
      caption: true,
      zoom: 1,
      isFullscreen: false,
    }
    vi.stubGlobal("__TAURI__", {})
    vi.stubGlobal("__ALOOK_NATIVE_RUNTIME__", { platform: "macos", formFactor: "desktop" })
    vi.stubGlobal("__alookNativeGeometry", {
      getSnapshot: () => ({ status: "ready", insets: { ...insets } }),
      subscribe: (cb: () => void) => {
        events.addEventListener("change", cb)
        return () => events.removeEventListener("change", cb)
      },
    })
    const top = () => document.documentElement.style.getPropertyValue("--app-desktop-chrome-top")
    const surface = () => document.documentElement.getAttribute("data-alook-desktop-chrome-surface")
    const update = (patch: Partial<typeof insets>) => {
      Object.assign(insets, patch)
      act(() => { events.dispatchEvent(new Event("change")) })
    }
    const adapter = createTauriDesktopChromeAdapter()
    const hook = renderHook(() => useDesktopWindowChrome(adapter, { ownTabChrome: true }))
    try {
      expect(top()).toBe("38px")
      expect(surface()).toBe("frameless")
      update({ zoom: 0.8 })
      expect(top()).toBe("47.5px")
      update({ zoom: 1.25 })
      expect(top()).toBe("30.4px")
      update({ isFullscreen: true, caption: false, top: 0 })
      expect(top()).toBe("36px")
      expect(surface()).toBe("frameless")
      update({ isFullscreen: false, caption: true, top: 32 })
      expect(top()).toBe("30.4px")
    } finally {
      hook.unmount()
      vi.unstubAllGlobals()
    }
    expect(top()).toBe("")
    expect(surface()).toBeNull()
  })

  it("sets data-alook-desktop-tab-chrome, data-alook-desktop-chrome-surface, writes --app-desktop-chrome-top, and notifies useSafeAreaBoundary via alook:geometry-change", () => {
    const safeBounds = document.createElement("div")
    safeBounds.setAttribute("data-slot", "app-safe-bounds")
    let topPx = 0
    vi.spyOn(safeBounds, "getBoundingClientRect").mockImplementation(() => ({
      x: 0,
      y: topPx,
      top: topPx,
      left: 0,
      right: 1200,
      bottom: 800,
      width: 1200,
      height: 800 - topPx,
      toJSON: () => ({}),
    } as DOMRect))
    document.body.appendChild(safeBounds)

    const onGeometryChange = vi.fn(() => {
      const topVar = document.documentElement.style.getPropertyValue("--app-desktop-chrome-top")
      topPx = Number.parseFloat(topVar || "0") || 0
    })
    window.addEventListener("alook:geometry-change", onGeometryChange)

    const linuxAdapter = createStaticDesktopChromeAdapter({
      chromeMode: "native-frame-strip",
      insets: { left: 0, right: 0, height: 34 },
      isFullscreen: false,
      isMaximized: false,
      isWindowFocused: true,
      supportsSnapHover: false,
      maximizeButtonState: "idle",
    })

    const boundaryHook = renderHook(() => useSafeAreaBoundary(true))
    expect(boundaryHook.result.current?.top).toBe(0)

    const chromeHook = renderHook(() => useDesktopWindowChrome(linuxAdapter, { ownTabChrome: true }))
    expect(document.documentElement.getAttribute("data-alook-desktop-tab-chrome")).toBe("active")
    expect(document.documentElement.getAttribute("data-alook-desktop-chrome-surface")).toBe("native-strip")
    expect(document.documentElement.style.getPropertyValue("--app-desktop-chrome-top")).toBe("34px")
    expect(onGeometryChange).toHaveBeenCalled()

    // Triggering alook:geometry-change synchronously refreshes useSafeAreaBoundary.
    act(() => {
      window.dispatchEvent(new Event("alook:geometry-change"))
    })
    expect(boundaryHook.result.current?.top).toBe(34)

    chromeHook.unmount()
    expect(document.documentElement.getAttribute("data-alook-desktop-tab-chrome")).toBeNull()
    expect(document.documentElement.getAttribute("data-alook-desktop-chrome-surface")).toBeNull()
    expect(document.documentElement.style.getPropertyValue("--app-desktop-chrome-top")).toBe("")

    boundaryHook.unmount()
    window.removeEventListener("alook:geometry-change", onGeometryChange)
    safeBounds.remove()
  })

  it("does not toggle root chrome attributes or emit alook:geometry-change on focus/blur or maximizeButtonState transitions", () => {
    const listeners = new Set<() => void>()
    let snapshot: import("@/lib/desktop-chrome/types").DesktopChromeSnapshot = {
      chromeMode: "integrated-right-controls",
      insets: { left: 0, right: 138, height: 38 },
      isFullscreen: false,
      isMaximized: false,
      isWindowFocused: true,
      supportsSnapHover: true,
      maximizeButtonState: "idle",
    }
    const reactiveAdapter: import("@/lib/desktop-chrome/types").DesktopWindowChromeAdapter = {
      getSnapshot: () => snapshot,
      subscribe: (cb) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
      windowActions: {
        minimize: async () => {},
        toggleMaximize: async () => {},
        close: async () => {},
        reportMaximizeButtonRect: () => {},
      },
      onNativeCloseTabRequest: () => () => {},
    }

    const emit = (patch: Partial<import("@/lib/desktop-chrome/types").DesktopChromeSnapshot>) => {
      snapshot = { ...snapshot, ...patch }
      for (const listener of listeners) listener()
    }

    const chromeHook = renderHook(() => useDesktopWindowChrome(reactiveAdapter, { ownTabChrome: true }))
    expect(document.documentElement.getAttribute("data-alook-desktop-tab-chrome")).toBe("active")
    expect(document.documentElement.getAttribute("data-alook-desktop-chrome-surface")).toBe("frameless")
    expect(document.documentElement.style.getPropertyValue("--app-desktop-chrome-top")).toBe("38px")

    const onGeometryChange = vi.fn()
    const attrMutations: string[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (
          record.attributeName === "data-alook-desktop-tab-chrome"
          || record.attributeName === "data-alook-desktop-chrome-surface"
        ) {
          attrMutations.push(
            `${record.attributeName}=${document.documentElement.getAttribute(record.attributeName) ?? "removed"}`,
          )
        }
      }
    })
    observer.observe(document.documentElement, { attributes: true })
    window.addEventListener("alook:geometry-change", onGeometryChange)

    act(() => emit({ maximizeButtonState: "hover" }))
    act(() => emit({ maximizeButtonState: "pressed" }))
    act(() => emit({ maximizeButtonState: "idle" }))
    act(() => emit({ isWindowFocused: false }))
    act(() => emit({ isWindowFocused: true }))

    expect(onGeometryChange).not.toHaveBeenCalled()
    expect(attrMutations).toEqual([])
    expect(document.documentElement.getAttribute("data-alook-desktop-tab-chrome")).toBe("active")
    expect(document.documentElement.getAttribute("data-alook-desktop-chrome-surface")).toBe("frameless")
    expect(document.documentElement.style.getPropertyValue("--app-desktop-chrome-top")).toBe("38px")

    // Switching surface while height remains identical still dispatches alook:geometry-change.
    act(() => emit({ chromeMode: "native-frame-strip", insets: { left: 0, right: 0, height: 38 } }))
    expect(document.documentElement.getAttribute("data-alook-desktop-chrome-surface")).toBe("native-strip")
    expect(onGeometryChange).toHaveBeenCalledTimes(1)

    // Unmount still cleans up and fires alook:geometry-change once more.
    chromeHook.unmount()
    expect(document.documentElement.getAttribute("data-alook-desktop-tab-chrome")).toBeNull()
    expect(document.documentElement.getAttribute("data-alook-desktop-chrome-surface")).toBeNull()
    expect(document.documentElement.style.getPropertyValue("--app-desktop-chrome-top")).toBe("")
    expect(onGeometryChange).toHaveBeenCalledTimes(2)

    observer.disconnect()
    window.removeEventListener("alook:geometry-change", onGeometryChange)
  })
})
