import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import * as apiClient from "@/lib/api/client"
import type { DashboardContent } from "@alook/shared/dashboard"
import { AlookDashboardSheetSurface } from "./alook-dashboard-sheet-body"

const BASE_CONTENT: DashboardContent = {
  description: "Live sales metrics.",
  datasets: {
    rev: {
      columns: [{ key: "q", label: "Q", type: "text" }, { key: "mrr", label: "MRR", type: "currency", currency: "USD" }],
      rows: [["Q1", 100000], ["Q2", 120000]],
    },
  },
  widgets: [{ id: "k1", type: "metric", title: "Total MRR", dataset: "rev", value: "mrr", compareBy: "q" }],
}

const makeSurface = (id = "pg_dash_1", withShare = false) => (
  <AlookDashboardSheetSurface
    page={{ kind: "alook_page", id, type: "dashboard", title: "Q4 Pulse" }}
    open fullscreen={false} onToggleFullscreen={vi.fn()} onClose={vi.fn()} titleSlot={(t) => <span>{t}</span>}
    shareTrigger={(pid) => (withShare ? <button type="button" data-share={pid}>Share</button> : null)}
  />
)

describe("AlookDashboardSheetSurface", () => {
  beforeEach(() => {
    const obs = class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() }
    vi.stubGlobal("ResizeObserver", obs)
    vi.stubGlobal("IntersectionObserver", obs)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("loads dashboard R2 doc JSON, renders metrics + share action, and surfaces parse/fetch errors", async () => {
    const spy = vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      id: "pg_dash_1", type: "dashboard", title: "Q4 Pulse", markdown: JSON.stringify(BASE_CONTENT),
      etag: "etag-1", updatedAt: "2026-12-26T12:00:00.000Z", canEdit: false, canManageShare: true,
    })
    const okView = renderCommunity(makeSurface("pg_dash_1", true))
    await waitFor(() => expect(screen.getByText("$120K")).toBeTruthy())
    expect(screen.getByRole("button", { name: "Share" })).toBeTruthy()
    expect(spy).toHaveBeenCalledTimes(1)
    okView.unmount()

    spy.mockResolvedValueOnce({
      id: "pg_dash_bad", type: "dashboard", title: "Bad", markdown: "{not-json",
      etag: "etag-2", updatedAt: "2026-12-26T12:00:00.000Z", canEdit: false, canManageShare: false,
    })
    const badView = renderCommunity(makeSurface("pg_dash_bad"))
    await waitFor(() => expect(screen.getByText("Could not display dashboard")).toBeTruthy())
    badView.unmount()

    spy.mockRejectedValueOnce(new Error("Network down"))
    renderCommunity(makeSurface("pg_dash_err"))
    await waitFor(() => expect(screen.getByText("Could not open page")).toBeTruthy())
  })
})
