import { afterEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import * as themeStyles from "@/lib/theme/theme-styles"
import { usePreloadServerThemePacks } from "./use-preload-server-theme-packs"

function PreloadProbe({ themes }: { themes: readonly (string | null | undefined)[] | null | undefined }) {
  usePreloadServerThemePacks(themes)
  return null
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("usePreloadServerThemePacks", () => {
  it("skips preloading when joined servers have only default, empty, or invalid themes", () => {
    const preloadSpy = vi.spyOn(themeStyles, "preloadThemePack").mockImplementation(() => {})

    const view = render(
      <PreloadProbe
        themes={[
          null,
          undefined,
          "",
          "technostalgia",
          JSON.stringify({ v: 1, pack: "technostalgia", mode: "dark" }),
          "{not-json",
          JSON.stringify({ v: 1, pack: "INVALID PACK!", mode: "inherit" }),
          JSON.stringify({ v: 1, pack: "../escape", mode: "inherit" }),
        ]}
      />,
    )

    expect(preloadSpy).not.toHaveBeenCalled()
    view.unmount()
  })

  it("preloads each distinct non-default theme pack once and ignores reference-only server list updates", () => {
    const preloadSpy = vi.spyOn(themeStyles, "preloadThemePack").mockImplementation(() => {})

    const view = render(
      <PreloadProbe
        themes={[
          null,
          "festive-lights",
          JSON.stringify({ v: 1, pack: "festive-lights", mode: "dark" }),
        ]}
      />,
    )

    expect(preloadSpy).toHaveBeenCalledTimes(1)
    expect(preloadSpy).toHaveBeenCalledWith("festive-lights")

    view.rerender(
      <PreloadProbe
        themes={[
          "technostalgia",
          JSON.stringify({ v: 1, pack: "festive-lights", mode: "dark" }),
        ]}
      />,
    )
    expect(preloadSpy).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("starts preloading when a themed server appears after initial default-only server list", () => {
    const preloadSpy = vi.spyOn(themeStyles, "preloadThemePack").mockImplementation(() => {})

    const view = render(<PreloadProbe themes={[null, "technostalgia"]} />)
    expect(preloadSpy).not.toHaveBeenCalled()

    view.rerender(
      <PreloadProbe
        themes={[null, "technostalgia", "festive-lights", JSON.stringify({ v: 1, pack: "tokyo-ai-lab" })]}
      />,
    )
    expect(preloadSpy).toHaveBeenCalledTimes(2)
    expect(preloadSpy).toHaveBeenCalledWith("festive-lights")
    expect(preloadSpy).toHaveBeenCalledWith("tokyo-ai-lab")
    view.unmount()
  })
})
