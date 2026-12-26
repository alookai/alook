import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@/test/react-dom-harness"

const mockPathname = vi.fn<() => string | null>()
vi.mock("next/navigation", () => ({ usePathname: () => mockPathname() }))

import { DashboardShellClient } from "./dashboard-shell-client"

const TOKEN = "A".repeat(43)
const VALID_MARKDOWN = JSON.stringify({
  datasets: {
    rev: { columns: [{ key: "q", label: "Q" }, { key: "mrr", label: "MRR", type: "currency" }], rows: [["Q1", 150000]] },
  },
  widgets: [{ id: "k1", type: "metric", title: "Total MRR", dataset: "rev", value: "mrr" }],
})

describe("DashboardShellClient", () => {
  beforeEach(() => {
    const obs = class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() }
    vi.stubGlobal("ResizeObserver", obs)
    vi.stubGlobal("IntersectionObserver", obs)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("fetches /api/public/pages/:token/dashboard with credentials omit and renders AlookDashboardView", async () => {
    mockPathname.mockReturnValue(`/d/${TOKEN}`)
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ title: "Public Pulse", markdown: VALID_MARKDOWN, updatedAt: "2026-12-26T12:00:00Z", etag: "e1" }),
    )
    render(<DashboardShellClient />)
    await waitFor(() => expect(screen.getByText("$150K")).toBeTruthy())
    expect(fetchSpy).toHaveBeenCalledWith(
      `/api/public/pages/${TOKEN}/dashboard`,
      expect.objectContaining({ method: "GET", credentials: "omit" }),
    )
  })

  it("renders NotFoundContent on 404 or invalid token path and error state on 500", async () => {
    mockPathname.mockReturnValue("/d/short")
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const invalidView = render(<DashboardShellClient />)
    await waitFor(() => expect(screen.getByText(/page not found/i)).toBeTruthy())
    expect(fetchSpy).not.toHaveBeenCalled()
    invalidView.unmount()

    mockPathname.mockReturnValue(`/d/${TOKEN}`)
    fetchSpy.mockResolvedValueOnce(Response.json({ error: "not found" }, { status: 404 }))
    const nfView = render(<DashboardShellClient />)
    await waitFor(() => expect(screen.getByText(/page not found/i)).toBeTruthy())
    nfView.unmount()

    fetchSpy.mockResolvedValueOnce(Response.json({ error: "boom" }, { status: 500 }))
    render(<DashboardShellClient />)
    await waitFor(() => expect(screen.getByText("Could not display dashboard")).toBeTruthy())
  })
})
