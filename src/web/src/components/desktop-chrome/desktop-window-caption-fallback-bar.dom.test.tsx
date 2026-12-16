import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DesktopWindowCaptionFallbackBar } from "./desktop-window-caption-fallback-bar"

const fallbackMock = vi.hoisted(() => ({
  active: true,
}))

vi.mock("@/hooks/use-desktop-caption-fallback", () => ({
  useDesktopCaptionFallback: () => ({
    active: fallbackMock.active,
    chrome: {
      chromeMode: "integrated-right-controls" as const,
      insets: { left: 0, right: 138, height: 38 },
      isFullscreen: false,
      isMaximized: false,
      isWindowFocused: true,
      supportsSnapHover: false,
      maximizeButtonState: "idle" as const,
    },
    windowActions: {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      reportMaximizeButtonRect: vi.fn(),
    },
  }),
}))

describe("DesktopWindowCaptionFallbackBar", () => {
  afterEach(() => {
    fallbackMock.active = true
    document.documentElement.removeAttribute("data-tn-mode")
    document.documentElement.classList.remove("dark")
  })

  it.each(["light", "dark"] as const)(
    "applies .alook-tn without stamping data-tn-mode so %s mode inherits from <html>",
    (mode) => {
      document.documentElement.setAttribute("data-tn-mode", mode)
      if (mode === "dark") {
        document.documentElement.classList.add("dark")
      }

      const view = render(
        <TooltipProvider>
          <DesktopWindowCaptionFallbackBar />
        </TooltipProvider>,
      )

      const bar = screen.getByTestId("desktop-caption-fallback")
      expect(bar).toHaveClass("alook-tn", "bg-(--app-frame)")
      expect(bar).not.toHaveAttribute("data-tn-mode")
      expect(bar).toHaveStyle({ height: "38px" })
      view.unmount()
    },
  )
})
