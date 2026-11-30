import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { OPEN_ARTIFACT_SANDBOX } from "@/lib/community/open-artifact-policy"
import { tid } from "@/lib/community/testids"
import { PublicPageUnavailable, PublicPageViewer } from "./public-page-viewer"

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}))

describe("PublicPageViewer", () => {
  afterEach(() => {
    vi.restoreAllMocks()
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
})
