import { act, render } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  desktop: true,
  tauri: true,
  theme: "light" as string | undefined,
}))

vi.mock("@alook/shared/mode", () => ({
  isDesktop: () => mocks.desktop,
  isTauri: () => mocks.tauri,
  tauriInvoke: mocks.invoke,
}))
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: mocks.theme }) }))

import { readTauriWindowBackground, resetTauriSplashscreenSyncForTest, TauriThemeSync } from "./tauri-theme-sync"
import {
  holdThemeSwitchGuardForTransition,
  releaseThemeSwitchGuardForTransition,
  resetThemeSwitchGuardForTest,
} from "@/lib/theme/theme-switch-guard"

let meta: HTMLMetaElement
let pixels: number[]
let drawn: string

beforeEach(() => {
  resetTauriSplashscreenSyncForTest()
  mocks.invoke.mockReset().mockResolvedValue(undefined)
  mocks.desktop = mocks.tauri = true
  mocks.theme = "light"
  meta = document.createElement("meta")
  meta.name = "theme-color"
  meta.content = "rgb(224, 213, 192)"
  document.head.appendChild(meta)
  document.body.style.setProperty("--app-edge-fade-color", meta.content)
  pixels = [224, 213, 192, 255]
  drawn = ""
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    set fillStyle(value: string) { drawn = value },
    fillRect() {},
    getImageData: () => ({ data: pixels }),
  } as unknown as CanvasRenderingContext2D)
})

afterEach(() => {
  meta.remove()
  document.documentElement.classList.remove("dark", "light")
  document.body.style.removeProperty("--app-edge-fade-color")
  resetThemeSwitchGuardForTest()
  vi.restoreAllMocks()
})

async function mount() {
  let view!: ReturnType<typeof render>
  await act(async () => { view = render(<TauriThemeSync />) })
  return view
}

describe("desktop published surface synchronization", () => {
  it("reads the publication and resynchronizes after navigation without a theme change", async () => {
    const view = await mount()
    expect(drawn).toBe("rgb(224, 213, 192)")
    expect(mocks.invoke).toHaveBeenCalledWith("set_window_theme", { dark: false, background: [224, 213, 192] })

    document.body.style.setProperty("--app-edge-fade-color", "rgb(255, 253, 248)")
    pixels = [255, 253, 248, 255]
    await act(async () => { window.dispatchEvent(new Event("alook:theme-color-change")) })
    expect(drawn).toBe("rgb(255, 253, 248)")
    expect(mocks.invoke.mock.calls).toEqual([
      ["set_window_theme", { dark: false, background: [224, 213, 192] }],
      ["close_splashscreen"],
      ["set_window_theme", { dark: false, background: [255, 253, 248] }],
    ])

    view.unmount()
    mocks.invoke.mockClear()
    window.dispatchEvent(new Event("alook:theme-color-change"))
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it("replaces the theme listener when the resolved theme changes without repeating close_splashscreen", async () => {
    const view = await mount()
    mocks.theme = "dark"
    document.body.style.setProperty("--app-edge-fade-color", "rgb(13, 13, 13)")
    pixels = [13, 13, 13, 255]
    await act(async () => { view.rerender(<TauriThemeSync />) })
    mocks.invoke.mockClear()
    await act(async () => { window.dispatchEvent(new Event("alook:theme-color-change")) })
    expect(mocks.invoke.mock.calls).toEqual([
      ["set_window_theme", { dark: true, background: [13, 13, 13] }],
    ])
  })

  it("keeps native startup paint before publication and rejects translucent samples", async () => {
    document.body.style.removeProperty("--app-edge-fade-color")
    meta.content = "#ffffff"
    expect(readTauriWindowBackground(document)).toBeNull()
    await mount()
    expect(mocks.invoke).toHaveBeenCalledWith("set_window_theme", { dark: false })
    document.body.style.setProperty("--app-edge-fade-color", "rgb(224, 213, 192)")
    pixels = [224, 213, 192, 128]
    expect(readTauriWindowBackground(document)).toBeNull()
  })

  it.each(["missing context", "canvas error"])("still completes startup after %s", async failure => {
    const context = vi.mocked(HTMLCanvasElement.prototype.getContext)
    if (failure === "missing context") context.mockReturnValue(null)
    else context.mockImplementation(() => { throw new Error("canvas unavailable") })
    await mount()
    expect(mocks.invoke.mock.calls).toEqual([
      ["set_window_theme", { dark: false }],
      ["close_splashscreen"],
    ])
  })

  it.each(["mobile", "browser", "unresolved"])("does not send desktop commands for %s", async mode => {
    if (mode === "mobile") mocks.desktop = false
    if (mode === "browser") mocks.tauri = false
    if (mode === "unresolved") mocks.theme = undefined
    await mount()
    await act(async () => { window.dispatchEvent(new Event("alook:theme-color-change")) })
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it("defers set_window_theme while a View Transition is active and flushes once on settle", async () => {
    const view = await mount()
    mocks.invoke.mockClear()

    // Start active View Transition: rerender + color-change must emit 0 mid-ripple IPC calls.
    holdThemeSwitchGuardForTransition(42)
    document.documentElement.classList.remove("light")
    document.documentElement.classList.add("dark")
    mocks.theme = "dark"
    document.body.style.setProperty("--app-edge-fade-color", "rgb(13, 13, 13)")
    pixels = [13, 13, 13, 255]
    await act(async () => {
      view.rerender(<TauriThemeSync />)
      window.dispatchEvent(new Event("alook:theme-color-change"))
    })
    expect(mocks.invoke).not.toHaveBeenCalled()

    // Settling the View Transition flushes once with the final dark payload.
    await act(async () => { releaseThemeSwitchGuardForTransition(42) })
    expect(mocks.invoke.mock.calls).toEqual([
      ["set_window_theme", { dark: true, background: [13, 13, 13] }],
    ])

    // Switching back to light via classList overrides a stale dark closure on color-change.
    mocks.invoke.mockClear()
    holdThemeSwitchGuardForTransition(43)
    document.documentElement.classList.remove("dark")
    document.documentElement.classList.add("light")
    document.body.style.setProperty("--app-edge-fade-color", "rgb(250, 246, 238)")
    pixels = [250, 246, 238, 255]
    await act(async () => { window.dispatchEvent(new Event("alook:theme-color-change")) })
    expect(mocks.invoke).not.toHaveBeenCalled()
    await act(async () => { releaseThemeSwitchGuardForTransition(43) })
    expect(mocks.invoke.mock.calls).toEqual([
      ["set_window_theme", { dark: false, background: [250, 246, 238] }],
    ])

    // A second deferred settle with the exact same payload is deduplicated.
    mocks.invoke.mockClear()
    holdThemeSwitchGuardForTransition(44)
    await act(async () => { window.dispatchEvent(new Event("alook:theme-color-change")) })
    await act(async () => { releaseThemeSwitchGuardForTransition(44) })
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
})
