import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { OPEN_ARTIFACT_SANDBOX } from "@/lib/community/open-artifact-policy"
import { tid } from "@/lib/community/testids"
import { PublicPageUnavailable, PublicPageViewer } from "./public-page-viewer"

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}))

describe("PublicPageViewer", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))
    vi.stubGlobal("IntersectionObserver", class {
      observe = vi.fn()
      disconnect = vi.fn()
      unobserve = vi.fn()
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("mounts the verified read-only iframe and renders the stylized Made with Alook Badge", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      title: "Launch Brief",
      type: "docs",
      embedUrl: "https://page.alook.ai/alook/open/art_pub12345678#ticket=abc",
      allowedOrigins: ["https://page.alook.ai"],
      expiresAt: "2026-11-30T13:00:00Z",
    }), { status: 200, headers: { "content-type": "application/json" } }))

    render(<PublicPageViewer token={"A".repeat(43)} title="Launch Brief" />)

    const frame = await waitFor(() => screen.getByTestId(tid.publicPageFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://page.alook.ai/alook/open/art_pub12345678#ticket=abc")
    expect(frame.getAttribute("sandbox")).toBe(OPEN_ARTIFACT_SANDBOX)

    const badge = screen.getByTestId(tid.publicPageBadge)
    expect(badge.getAttribute("data-slot")).toBe("badge")
    expect(badge.getAttribute("data-dismiss-visible")).toBe("false")
    expect(badge.textContent).toContain("Made with")
    expect(badge.textContent).toContain("Alook")

    const link = screen.getByTestId(tid.publicPageBadgeLink) as HTMLAnchorElement
    expect(link.getAttribute("href")).toBe("https://alook.ai")
    expect(link.getAttribute("target")).toBe("_blank")
    expect(link.getAttribute("rel")).toBe("noopener noreferrer")
  })

  it("reveals the dismiss control on hover and dismisses the badge as client-only state", async () => {
    render(<PublicPageUnavailable />)

    const badge = screen.getByTestId(tid.publicPageBadge)
    const dismiss = screen.getByTestId(tid.publicPageBadgeDismiss)
    expect(badge.getAttribute("data-dismiss-visible")).toBe("false")
    expect(dismiss.getAttribute("data-dismiss-visible")).toBe("false")

    fireEvent.pointerEnter(badge, { pointerType: "mouse" })
    expect(badge.getAttribute("data-dismiss-visible")).toBe("true")
    expect(dismiss.getAttribute("data-dismiss-visible")).toBe("true")

    fireEvent.click(dismiss)
    await waitFor(() => {
      expect(screen.queryByTestId(tid.publicPageBadge)).toBeNull()
    })
  })

  it("keeps touch taps from revealing the hover-only dismiss state", () => {
    render(<PublicPageUnavailable />)
    const badge = screen.getByTestId(tid.publicPageBadge)
    fireEvent.pointerEnter(badge, { pointerType: "touch" })
    expect(badge.getAttribute("data-dismiss-visible")).toBe("false")
  })

  it("renders Page unavailable when public sharing is turned off", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Page not found" }), { status: 404 }),
    )

    render(<PublicPageViewer token={"B".repeat(43)} title="Launch Brief" />)

    const unavailable = await waitFor(() => screen.getByTestId(tid.publicPageUnavailable))
    expect(unavailable.textContent).toContain("This page is unavailable or sharing is turned off.")
    expect(screen.queryByTestId(tid.publicPageFrame)).toBeNull()
    expect(screen.getByTestId(tid.publicPageBadge)).toBeTruthy()
  })

  it("blocks untrusted embed origins without mounting an iframe", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      title: "Launch Brief",
      type: "docs",
      embedUrl: "https://evil.example/a/art_1",
      allowedOrigins: ["https://page.alook.ai"],
      expiresAt: "2026-11-30T13:00:00Z",
    }), { status: 200, headers: { "content-type": "application/json" } }))

    render(<PublicPageViewer token={"C".repeat(43)} title="Launch Brief" />)

    await waitFor(() => {
      expect(screen.getByText("Blocked untrusted page")).toBeTruthy()
    })
    expect(screen.queryByTestId(tid.publicPageFrame)).toBeNull()
  })

  it("renders standalone unavailable state with a direct link to https://alook.ai", () => {
    render(<PublicPageUnavailable />)
    expect(screen.getByTestId(tid.publicPageUnavailable).textContent).toContain("Page unavailable")
    const goToAlook = screen.getByText("Go to Alook").closest("a")
    expect(goToAlook?.getAttribute("href")).toBe("https://alook.ai")
  })

  it("retries after a transient viewer-token error and mounts the iframe", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Host unavailable" }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        title: "Launch Brief",
        type: "docs",
        embedUrl: "https://page.alook.ai/alook/open/art_retry#ticket=ok",
        allowedOrigins: ["https://page.alook.ai"],
        expiresAt: "2026-11-30T13:00:00Z",
      }), { status: 200, headers: { "content-type": "application/json" } }))

    render(<PublicPageViewer token={"D".repeat(43)} title="Launch Brief" />)

    const retryButton = await waitFor(() => screen.getByRole("button", { name: /retry/i }))
    fireEvent.click(retryButton)

    const frame = await waitFor(() => screen.getByTestId(tid.publicPageFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://page.alook.ai/alook/open/art_retry#ticket=ok")
  })

  it("keeps the branded loading overlay visible across bootstrap iframe onLoad until trusted shell_ready arrives", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      title: "Launch Brief",
      type: "docs",
      embedUrl: "https://page.alook.ai/alook/open/art_boot#ticket=abc",
      allowedOrigins: ["https://page.alook.ai"],
      expiresAt: "2026-11-30T13:00:00Z",
    }), { status: 200, headers: { "content-type": "application/json" } }))

    render(<PublicPageViewer token={"E".repeat(43)} title="Launch Brief" />)

    const loading = screen.getByTestId(tid.publicPageLoading)
    expect(loading.textContent).toContain("Launch Brief")
    expect(loading.textContent).toContain("Opening page…")

    const frame = await waitFor(() => screen.getByTestId(tid.publicPageFrame) as HTMLIFrameElement)
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { value: fakeWindow, configurable: true })

    // Bootstrap HTML fires iframe onLoad early; overlay must stay up so bare bootstrap content never flashes.
    fireEvent.load(frame)
    expect(screen.getByTestId(tid.publicPageLoading)).toBeTruthy()
    expect(frame.className).toContain("opacity-0")

    // Untrusted shell_ready must not clear loading.
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://evil.example",
        source: fakeWindow,
        data: { openArtifact: "shell_ready", artifact: "art_boot" },
      }))
    })
    expect(screen.getByTestId(tid.publicPageLoading)).toBeTruthy()

    // Trusted shell_ready clears the loading overlay and reveals the iframe.
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://page.alook.ai",
        source: fakeWindow,
        data: { openArtifact: "shell_ready", artifact: "art_boot" },
      }))
    })

    await waitFor(() => {
      expect(screen.queryByTestId(tid.publicPageLoading)).toBeNull()
    })
    expect(frame.className).toContain("opacity-100")
  })

  it("shows a retryable error screen on trusted bootstrap_error and recovers on Retry", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        title: "Launch Brief",
        type: "docs",
        embedUrl: "https://page.alook.ai/alook/open/art_fail#ticket=bad",
        allowedOrigins: ["https://page.alook.ai"],
        expiresAt: "2026-11-30T13:00:00Z",
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        title: "Launch Brief",
        type: "docs",
        embedUrl: "https://page.alook.ai/alook/open/art_fail#ticket=good",
        allowedOrigins: ["https://page.alook.ai"],
        expiresAt: "2026-11-30T13:05:00Z",
      }), { status: 200, headers: { "content-type": "application/json" } }))

    render(<PublicPageViewer token={"F".repeat(43)} title="Launch Brief" />)

    const frame = await waitFor(() => screen.getByTestId(tid.publicPageFrame) as HTMLIFrameElement)
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { value: fakeWindow, configurable: true })

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://page.alook.ai",
        source: fakeWindow,
        data: { openArtifact: "bootstrap_error", message: "Could not open Page." },
      }))
    })

    await waitFor(() => {
      expect(screen.getByText("Couldn't open page")).toBeTruthy()
    })
    expect(screen.queryByTestId(tid.publicPageFrame)).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: /retry/i }))
    const retriedFrame = await waitFor(() => screen.getByTestId(tid.publicPageFrame) as HTMLIFrameElement)
    expect(retriedFrame.getAttribute("src")).toBe("https://page.alook.ai/alook/open/art_fail#ticket=good")
    expect(screen.getByTestId(tid.publicPageLoading)).toBeTruthy()
  })

  it("reveals the iframe after the safety fallback timeout if shell_ready never arrives", async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      title: "Launch Brief",
      type: "docs",
      embedUrl: "https://page.alook.ai/alook/open/art_slow#ticket=abc",
      allowedOrigins: ["https://page.alook.ai"],
      expiresAt: "2026-11-30T13:00:00Z",
    }), { status: 200, headers: { "content-type": "application/json" } }))

    render(<PublicPageViewer token={"G".repeat(43)} title="Launch Brief" />)

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const frame = screen.getByTestId(tid.publicPageFrame) as HTMLIFrameElement
    expect(screen.getByTestId(tid.publicPageLoading)).toBeTruthy()
    expect(frame.className).toContain("opacity-0")

    await act(async () => {
      vi.advanceTimersByTime(12_000)
      vi.advanceTimersByTime(50)
      await Promise.resolve()
    })

    expect(screen.queryByTestId(tid.publicPageLoading)).toBeNull()
    expect(frame.className).toContain("opacity-100")
  })

  it("dismisses the Made with Alook badge on a rightward touch swipe and suppresses the link click", async () => {
    render(<PublicPageUnavailable />)
    const badge = screen.getByTestId(tid.publicPageBadge)
    const link = screen.getByTestId(tid.publicPageBadgeLink)
    const onLinkClick = vi.fn()
    link.addEventListener("click", onLinkClick)

    let now = 1_000
    vi.spyOn(performance, "now").mockImplementation(() => now)

    fireEvent.pointerDown(badge, { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 500 })
    now = 1_120
    fireEvent.pointerMove(badge, { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 260, clientY: 502 })
    expect(badge.getAttribute("data-swiping")).toBe("true")

    now = 1_250
    fireEvent.pointerUp(badge, { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 260, clientY: 502 })
    fireEvent.click(link)

    expect(onLinkClick).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(screen.queryByTestId(tid.publicPageBadge)).toBeNull()
    })
  })

  it("auto-dismisses the badge on a fast rightward flick and snaps back on a short slow swipe", async () => {
    render(<PublicPageUnavailable />)
    const badge = screen.getByTestId(tid.publicPageBadge)
    const link = screen.getByTestId(tid.publicPageBadgeLink)
    const onLinkClick = vi.fn()
    link.addEventListener("click", onLinkClick)

    let now = 1_000
    vi.spyOn(performance, "now").mockImplementation(() => now)

    // Short slow swipe (< 48px, slow velocity) should snap back and stay mounted.
    fireEvent.pointerDown(badge, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 500 })
    now = 1_300
    fireEvent.pointerMove(badge, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 224, clientY: 500 })
    expect(badge.getAttribute("data-swiping")).toBe("true")
    now = 1_600
    fireEvent.pointerUp(badge, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 224, clientY: 500 })
    expect(badge.getAttribute("data-swiping")).toBe("false")
    expect(screen.getByTestId(tid.publicPageBadge)).toBeTruthy()
    fireEvent.click(link)
    expect(onLinkClick).not.toHaveBeenCalled()

    // Normal tap (< 8px travel) should still allow clicking the link.
    now = 2_000
    fireEvent.pointerDown(badge, { pointerId: 3, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 500 })
    now = 2_050
    fireEvent.pointerUp(badge, { pointerId: 3, pointerType: "touch", isPrimary: true, clientX: 202, clientY: 501 })
    fireEvent.click(link)
    expect(onLinkClick).toHaveBeenCalledTimes(1)

    // Fast flick (>= 24px in 40ms -> 0.7 px/ms) should auto-dismiss.
    now = 3_000
    fireEvent.pointerDown(badge, { pointerId: 4, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 500 })
    now = 3_020
    fireEvent.pointerMove(badge, { pointerId: 4, pointerType: "touch", isPrimary: true, clientX: 228, clientY: 501 })
    now = 3_040
    fireEvent.pointerUp(badge, { pointerId: 4, pointerType: "touch", isPrimary: true, clientX: 228, clientY: 501 })

    await waitFor(() => {
      expect(screen.queryByTestId(tid.publicPageBadge)).toBeNull()
    })
  })
})
