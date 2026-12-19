import { act, render } from "@/test/react-dom-harness"
import { afterEach, describe, expect, it, vi } from "vitest"

const themeState = vi.hoisted(() => ({ theme: "system" as string | undefined }))

vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: themeState.theme }),
}))

import { LandingPoster, LandingReachPoster } from "./landing-reach-frame"

afterEach(() => {
  themeState.theme = "system"
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("LandingReachPoster and LandingPoster", () => {
  it("scales the hero device frame via ResizeObserver without synchronous mount layout reads", () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    let callback: ResizeObserverCallback | undefined
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { callback = cb }
      observe() {}
      disconnect() {}
    })

    const { container } = render(<LandingReachPoster />)
    expect(rectSpy).not.toHaveBeenCalled()
    act(() => {
      callback?.([{ contentRect: { width: 560 } } as ResizeObserverEntry], {} as ResizeObserver)
    })
    const canvas = container.querySelector<HTMLElement>('[data-testid="landing-reach-motion"] > div')!
    expect(canvas.style.getPropertyValue("--reach-scale")).toBe("0.5")
  })

  it("falls back to requestAnimationFrame scaling when ResizeObserver is unavailable and honors explicit theme on priority posters", () => {
    vi.stubGlobal("ResizeObserver", undefined)
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 280 } as DOMRect)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { cb(0); return 1 })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    themeState.theme = "dark"
    const darkView = render(
      <LandingPoster poster="/landing/posters/server.webp" darkPoster="/landing/posters/server-dark.webp" width={1120} height={660} priority />,
    )
    expect(darkView.container.querySelector("img")?.getAttribute("src")).toBe("/landing/posters/server-dark.webp")
    darkView.unmount()

    themeState.theme = "light"
    const lightView = render(<LandingReachPoster />)
    const canvas = lightView.container.querySelector<HTMLElement>('[data-testid="landing-reach-motion"] > div')!
    expect(canvas.style.getPropertyValue("--reach-scale")).toBe("0.25")
    expect(lightView.container.querySelector("img")?.getAttribute("src")).toBe("/landing/posters/server.webp")
  })
})
