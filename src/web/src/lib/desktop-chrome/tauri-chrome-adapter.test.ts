import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createTauriDesktopChromeAdapter,
  deriveDesktopChromeSnapshot,
  NONE_DESKTOP_CHROME_SNAPSHOT,
} from "./tauri-chrome-adapter"

const modeMocks = vi.hoisted(() => ({
  tauri: true,
  desktop: true,
  invoke: vi.fn(async () => ({ registrationId: 7 })),
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: () => modeMocks.tauri,
  isDesktop: () => modeMocks.desktop,
  tauriInvoke: (...args: unknown[]) => modeMocks.invoke(...args),
}))

describe("tauri-chrome-adapter", () => {
  beforeEach(() => {
    modeMocks.tauri = true
    modeMocks.desktop = true
    modeMocks.invoke.mockReset()
    modeMocks.invoke.mockResolvedValue({ registrationId: 7 })
  })

  it("returns none chrome snapshot on non-desktop Web and mobile", () => {
    expect(
      deriveDesktopChromeSnapshot({
        desktopTauri: false,
        platform: "macos",
        geometry: null,
        isWindowFocused: true,
      }),
    ).toEqual(NONE_DESKTOP_CHROME_SNAPSHOT)
  })

  it("divides unzoomed OS logical points by zoom across macOS and integrated Windows chrome", () => {
    const mac = deriveDesktopChromeSnapshot({
      desktopTauri: true,
      platform: "macos",
      geometry: {
        top: 38,
        right: 0,
        bottom: 0,
        left: 0,
        viewportWidth: 1200,
        viewportHeight: 800,
        caption: true,
        zoom: 1.25,
        leftInset: 80,
      },
      isWindowFocused: true,
    })
    expect(mac.chromeMode).toBe("integrated-left-controls")
    expect(mac.insets).toEqual({ left: 64, right: 0, height: 30.4 })
    expect(mac.isFullscreen).toBe(false)

    const macFullscreen = deriveDesktopChromeSnapshot({
      desktopTauri: true,
      platform: "macos",
      geometry: {
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        viewportWidth: 1440,
        viewportHeight: 900,
        caption: false,
        zoom: 1,
      },
      isWindowFocused: true,
    })
    expect(macFullscreen.isFullscreen).toBe(true)
    expect(macFullscreen.insets).toEqual({ left: 0, right: 0, height: 36 })

    const winIntegrated = deriveDesktopChromeSnapshot({
      desktopTauri: true,
      platform: "windows",
      geometry: {
        top: 38,
        right: 0,
        bottom: 0,
        left: 0,
        viewportWidth: 1200,
        viewportHeight: 800,
        caption: true,
        zoom: 1.25,
        chromeMode: "integrated-right-controls",
        rightInset: 138,
        isMaximized: true,
        supportsSnapHover: true,
        maximizeButtonState: "hover",
      },
      isWindowFocused: false,
    })
    expect(winIntegrated.chromeMode).toBe("integrated-right-controls")
    expect(winIntegrated.insets).toEqual({ left: 0, right: 110.4, height: 30.4 })
    expect(winIntegrated.isMaximized).toBe(true)
    expect(winIntegrated.isWindowFocused).toBe(false)
    expect(winIntegrated.supportsSnapHover).toBe(true)
    expect(winIntegrated.maximizeButtonState).toBe("hover")
  })

  it("falls back to native-frame-strip (0/0/34) on legacy Windows chrome and on Linux", () => {
    for (const platform of ["windows", "linux"] as const) {
      const snap = deriveDesktopChromeSnapshot({
        desktopTauri: true,
        platform,
        geometry: {
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          viewportWidth: 1200,
          viewportHeight: 800,
          caption: false,
          zoom: 1,
        },
        isWindowFocused: true,
      })
      expect(snap.chromeMode).toBe("native-frame-strip")
      expect(snap.insets).toEqual({ left: 0, right: 0, height: 34 })
    }
  })

  it("swallows ACL rejections on core:window actions and tracks browser focus/blur", async () => {
    const winTarget = new EventTarget() as EventTarget & Record<string, unknown>
    const docTarget = new EventTarget() as EventTarget & { hasFocus: () => boolean }
    let focused = true
    docTarget.hasFocus = () => focused

    winTarget.__ALOOK_NATIVE_RUNTIME__ = { platform: "macos", formFactor: "desktop" }
    winTarget.__TAURI__ = {
      window: {
        getCurrentWindow: () => ({
          minimize: () => Promise.reject(new Error("acl_denied")),
          toggleMaximize: () => Promise.reject(new Error("acl_denied")),
          close: () => Promise.reject(new Error("acl_denied")),
        }),
      },
    }
    vi.stubGlobal("window", winTarget)
    vi.stubGlobal("document", docTarget)

    const adapter = createTauriDesktopChromeAdapter()
    const notify = vi.fn()
    const unsub = adapter.subscribe(notify)
    expect(adapter.getSnapshot().isWindowFocused).toBe(true)

    focused = false
    winTarget.dispatchEvent(new Event("blur"))
    expect(adapter.getSnapshot().isWindowFocused).toBe(false)
    expect(notify).toHaveBeenCalledTimes(1)

    await expect(adapter.windowActions.minimize()).resolves.toBeUndefined()
    await expect(adapter.windowActions.toggleMaximize()).resolves.toBeUndefined()
    await expect(adapter.windowActions.close()).resolves.toBeUndefined()
    unsub()
  })
})
