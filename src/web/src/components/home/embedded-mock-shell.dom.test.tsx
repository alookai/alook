import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, screen } from "@/test/react-dom-harness"
import { EmbeddedMockShell } from "./embedded-mock-shell"

describe("EmbeddedMockShell", () => {
  const originalIntersectionObserver = window.IntersectionObserver

  afterEach(() => {
    window.IntersectionObserver = originalIntersectionObserver
    vi.restoreAllMocks()
  })

  it("defers /demo iframe until intersecting, shows skeleton while loading, and reveals on same-origin ready message", () => {
    let observerCallback: IntersectionObserverCallback | null = null
    const disconnect = vi.fn()
    const observe = vi.fn()

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null
      readonly rootMargin = ""
      readonly scrollMargin = "0px"
      readonly thresholds = [0.01]
      constructor(callback: IntersectionObserverCallback) {
        observerCallback = callback
      }
      disconnect = disconnect
      observe = observe
      takeRecords = () => []
      unobserve = vi.fn()
    }
    window.IntersectionObserver = MockIntersectionObserver

    const { container } = render(
      <EmbeddedMockShell
        title="Alook room preview"
        caption="Live shared room preview."
      />,
    )

    expect(screen.getByText("Live shared room preview.")).toBeInTheDocument()
    expect(observe).toHaveBeenCalledTimes(1)
    expect(container.querySelector("iframe")).toBeNull()

    // Enter viewport -> mounts hidden /demo iframe while skeleton remains busy
    act(() => {
      observerCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
    })
    expect(disconnect).toHaveBeenCalled()

    const iframe = container.querySelector('iframe[src="/demo"]') as HTMLIFrameElement | null
    expect(iframe).not.toBeNull()
    expect(iframe?.title).toBe("Alook room preview")
    expect(iframe?.style.opacity).toBe("0")
    expect(iframe?.getAttribute("aria-hidden")).toBe("true")
    expect(iframe?.tabIndex).toBe(-1)

    // Foreign-origin message must not flip readiness
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example",
          source: iframe?.contentWindow ?? null,
          data: { type: "alook-demo-ready" },
        }),
      )
    })
    expect(iframe?.style.opacity).toBe("0")

    // Matching same-origin ready message reveals the interactive iframe
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          source: iframe?.contentWindow ?? null,
          data: { type: "alook-demo-ready" },
        }),
      )
    })
    expect(iframe?.style.opacity).toBe("1")
    expect(iframe?.getAttribute("aria-hidden")).toBe("false")
    expect(iframe?.getAttribute("tabindex")).toBeNull()
  })
})
