import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@/test/react-dom-harness"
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

  it("mounts the verified read-only iframe and renders the floating Made with Alook badge", async () => {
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

    const badge = screen.getByTestId(tid.publicPageBadge) as HTMLAnchorElement
    expect(badge.getAttribute("href")).toBe("https://alook.ai")
    expect(badge.getAttribute("target")).toBe("_blank")
    expect(badge.textContent).toContain("Made with Alook")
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

  it("renders standalone unavailable state cleanly", () => {
    render(<PublicPageUnavailable />)
    expect(screen.getByTestId(tid.publicPageUnavailable).textContent).toContain("Page unavailable")
    expect(screen.getByTestId(tid.publicPageBadge).textContent).toContain("Made with Alook")
  })
})
