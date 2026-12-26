import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import * as apiClient from "@/lib/api/client"
import { emitPageStateUpdated } from "@/lib/community/media/open-artifact"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import type { DashboardContent } from "@alook/shared/dashboard"
import { AlookDashboardSheetSurface } from "./alook-dashboard-sheet-body"

const BASE_CONTENT: DashboardContent = {
  description: "Live sales metrics.",
  refresh: { label: "Refresh", prompt: "Refresh Q4 metrics" },
  datasets: {
    rev: {
      columns: [{ key: "quarter", label: "Quarter", type: "text" }, { key: "mrr", label: "MRR", type: "currency", currency: "USD" }],
      rows: [["Q1", 100000], ["Q2", 120000]],
    },
  },
  widgets: [{ id: "k1", type: "metric", title: "Total MRR", dataset: "rev", value: "mrr", compare: "previous" }],
}

const makeDoc = (over: Partial<Record<string, unknown>> = {}) => ({
  id: "pg_dash_1", type: "dashboard", title: "Q4 Pulse", markdown: JSON.stringify(BASE_CONTENT),
  etag: "etag-1", updatedAt: "2026-12-26T12:00:00.000Z", canEdit: false, canManageShare: true, ...over,
})

const liveResp = (version: number, updatedAt: string, mrr: number) => ({
  version,
  updatedAt,
  state: { datasets: { rev: { ...BASE_CONTENT.datasets.rev!, rows: [["Q1", 100000], ["Q2", mrr]] } } },
})

function mockApi(handlers: { doc?: (u: string) => unknown; state?: (u: string) => unknown; send?: () => unknown }) {
  return vi.spyOn(apiClient, "apiFetch").mockImplementation(async (url, init) => {
    const s = String(url)
    if (s.includes("/doc") && handlers.doc) return handlers.doc(s)
    if (s.includes("/state") && handlers.state) return handlers.state(s)
    if (s.includes("/send") && init?.method === "POST" && handlers.send) return handlers.send()
    throw new Error(`Unexpected apiFetch: ${s}`)
  })
}

const makeSurface = (id = "pg_dash_1", withShare = false) => (
  <AlookDashboardSheetSurface
    page={{ kind: "alook_page", id, type: "dashboard", title: "Q4 Pulse" }}
    open
    fullscreen={false}
    onToggleFullscreen={vi.fn()}
    onClose={vi.fn()}
    titleSlot={(t) => <span>{t}</span>}
    shareTrigger={(pid) => (withShare ? <button type="button" data-share={pid}>Share</button> : null)}
  />
)

describe("AlookDashboardSheetSurface", () => {
  beforeEach(() => {
    resetAnalyticsFoundationForTests()
    const obs = class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() }
    vi.stubGlobal("ResizeObserver", obs)
    vi.stubGlobal("IntersectionObserver", obs)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("loads dashboard doc, merges fresh live state, subscribes to WS updates, and handles Refresh", async () => {
    let stateCalls = 0
    const sendSpy = vi.fn(async () => ({ ok: true }))
    mockApi({
      doc: () => makeDoc(),
      state: () => (++stateCalls === 1
        ? liveResp(2, "2026-12-26T12:05:00.000Z", 150000)
        : liveResp(3, "2026-12-26T12:10:00.000Z", 195000)),
      send: () => sendSpy(),
    })
    const sendBeacon = vi.fn(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

    renderCommunity(makeSurface("pg_dash_1", true))
    await waitFor(() => expect(screen.getByText("$150K")).toBeTruthy())
    expect(screen.getByRole("button", { name: "Share" })).toBeTruthy()

    const refreshBtn = screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement
    fireEvent.click(refreshBtn)
    await waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1))
    expect(refreshBtn.disabled).toBe(true)

    act(() => emitPageStateUpdated({
      type: "community:page.state_updated", pageId: "pg_dash_1", version: 3, updatedAt: "2026-12-26T12:10:00.000Z",
    }))
    await waitFor(() => {
      expect(screen.getByText("$195K")).toBeTruthy()
      expect(refreshBtn.disabled).toBe(false)
    })
    flushAnalyticsEvents()
    expect(sendBeacon).toHaveBeenCalled()
  })

  it("ignores stale live state when state.updatedAt < doc.updatedAt and resets state on pageId change", async () => {
    mockApi({
      doc: (url) => (url.includes("pg_dash_b")
        ? makeDoc({ id: "pg_dash_b", etag: "etag-b" })
        : makeDoc({ id: "pg_dash_a", updatedAt: "2026-12-26T12:30:00.000Z" })),
      state: (url) => (url.includes("pg_dash_b")
        ? liveResp(1, "2026-12-26T12:40:00.000Z", 310000)
        : liveResp(5, "2026-12-26T11:00:00.000Z", 999000)),
    })
    const view = renderCommunity(makeSurface("pg_dash_a"))
    await waitFor(() => expect(screen.getByText("$120K")).toBeTruthy())
    expect(screen.queryByText("$999K")).toBeNull()

    view.rerender(makeSurface("pg_dash_b"))
    await waitFor(() => expect(screen.getByText("$310K")).toBeTruthy())
  })

  it("renders error state on invalid dashboard JSON and on doc fetch error", async () => {
    mockApi({ doc: () => makeDoc({ id: "pg_dash_bad", markdown: "{not-json" }) })
    const view = renderCommunity(makeSurface("pg_dash_bad"))
    await waitFor(() => expect(screen.getByText("Could not display dashboard")).toBeTruthy())
    view.unmount()

    vi.spyOn(apiClient, "apiFetch").mockRejectedValue(new Error("Network down"))
    renderCommunity(makeSurface("pg_dash_neterr"))
    await waitFor(() => expect(screen.getByText("Could not open page")).toBeTruthy())
  })

  it("clears refresh spinner cleanly when POST /send fails", async () => {
    mockApi({
      doc: () => makeDoc({ id: "pg_dash_senderr" }),
      state: () => ({ version: 0, updatedAt: null, state: {} }),
      send: () => { throw new Error("Bot offline") },
    })
    renderCommunity(makeSurface("pg_dash_senderr"))
    const refreshBtn = await waitFor(() => screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement)
    fireEvent.click(refreshBtn)
    await waitFor(() => expect(refreshBtn.disabled).toBe(false))
  })
})
