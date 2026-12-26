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
      columns: [
        { key: "quarter", label: "Quarter", type: "text" },
        { key: "mrr", label: "MRR", type: "currency", currency: "USD" },
      ],
      rows: [
        ["Q1", 100000],
        ["Q2", 120000],
      ],
    },
  },
  widgets: [
    { id: "k1", type: "metric", title: "Total MRR", dataset: "rev", value: "mrr", compare: "previous" },
  ],
}

const DASH_PAGE = {
  kind: "alook_page" as const,
  id: "pg_dash_1",
  type: "dashboard",
  title: "Q4 Pulse",
}

function makeDocPayload(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "pg_dash_1",
    type: "dashboard",
    title: "Q4 Pulse",
    markdown: JSON.stringify(BASE_CONTENT),
    etag: "etag-1",
    updatedAt: "2026-12-26T12:00:00.000Z",
    canEdit: false,
    canManageShare: true,
    ...overrides,
  }
}

describe("AlookDashboardSheetSurface", () => {
  beforeEach(() => {
    resetAnalyticsFoundationForTests()
    vi.stubGlobal("ResizeObserver", class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    })
    vi.stubGlobal("IntersectionObserver", class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("loads dashboard doc, merges fresh live state, subscribes to WS updates, and handles Refresh", async () => {
    let stateCalls = 0
    const sendSpy = vi.fn(async (_url: unknown, _init?: unknown) => ({ ok: true }))
    vi.spyOn(apiClient, "apiFetch").mockImplementation(async (url, init) => {
      if (String(url).includes("/doc")) return makeDocPayload()
      if (String(url).includes("/state")) {
        stateCalls += 1
        if (stateCalls === 1) {
          return {
            version: 2,
            updatedAt: "2026-12-26T12:05:00.000Z",
            state: {
              datasets: {
                rev: { ...BASE_CONTENT.datasets.rev!, rows: [["Q1", 100000], ["Q2", 150000]] },
              },
            },
          }
        }
        return {
          version: 3,
          updatedAt: "2026-12-26T12:10:00.000Z",
          state: {
            datasets: {
              rev: { ...BASE_CONTENT.datasets.rev!, rows: [["Q1", 100000], ["Q2", 195000]] },
            },
          },
        }
      }
      if (String(url).includes("/send") && init?.method === "POST") {
        return sendSpy(url, init)
      }
      throw new Error(`Unexpected apiFetch: ${String(url)}`)
    })

    const sendBeacon = vi.fn(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

    renderCommunity(
      <AlookDashboardSheetSurface
        openNonce={1}
        page={DASH_PAGE}
        open
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(t) => <span>{t}</span>}
        shareTrigger={(id) => <button type="button" data-share={id}>Share</button>}
      />,
    )

    // Fresh live state v2 ($150K) overrides base ($120K)
    await waitFor(() => {
      expect(screen.getByText("$150K")).toBeTruthy()
    })
    expect(screen.getByRole("button", { name: "Share" })).toBeTruthy()

    // Click Refresh -> posts prompt and disables button until WS state v3 arrives
    const refreshBtn = screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement
    fireEvent.click(refreshBtn)
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1)
    })
    expect(refreshBtn.disabled).toBe(true)

    // Emit WS update -> refetches state v3 ($195K) and clears refreshing spinner
    act(() => {
      emitPageStateUpdated({
        type: "community:page.state_updated",
        pageId: "pg_dash_1",
        version: 3,
        updatedAt: "2026-12-26T12:10:00.000Z",
      })
    })
    await waitFor(() => {
      expect(screen.getByText("$195K")).toBeTruthy()
      expect(refreshBtn.disabled).toBe(false)
    })

    flushAnalyticsEvents()
    expect(sendBeacon).toHaveBeenCalled()
  })

  it("ignores stale live state when state.updatedAt < doc.updatedAt (Gate-0 #2)", async () => {
    vi.spyOn(apiClient, "apiFetch").mockImplementation(async (url) => {
      if (String(url).includes("/doc")) return makeDocPayload({ updatedAt: "2026-12-26T12:30:00.000Z" })
      if (String(url).includes("/state")) {
        return {
          version: 1,
          updatedAt: "2026-12-26T11:00:00.000Z",
          state: {
            datasets: {
              rev: { ...BASE_CONTENT.datasets.rev!, rows: [["Q1", 100000], ["Q2", 999000]] },
            },
          },
        }
      }
      throw new Error(`Unexpected: ${String(url)}`)
    })

    renderCommunity(
      <AlookDashboardSheetSurface
        openNonce={1}
        page={DASH_PAGE}
        open
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(t) => <span>{t}</span>}
        shareTrigger={() => null}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText("$120K")).toBeTruthy()
    })
    expect(screen.queryByText("$999K")).toBeNull()
  })

  it("renders error state on invalid dashboard JSON and on doc fetch error", async () => {
    vi.spyOn(apiClient, "apiFetch").mockImplementation(async (url) => {
      if (String(url).includes("/doc")) return makeDocPayload({ id: "pg_dash_bad", markdown: "{not-json" })
      throw new Error("should not fetch state on invalid JSON")
    })

    const view = renderCommunity(
      <AlookDashboardSheetSurface
        openNonce={1}
        page={{ ...DASH_PAGE, id: "pg_dash_bad" }}
        open
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(t) => <span>{t}</span>}
        shareTrigger={() => null}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText("Could not display dashboard")).toBeTruthy()
    })
    view.unmount()

    vi.spyOn(apiClient, "apiFetch").mockRejectedValue(new Error("Network down"))
    renderCommunity(
      <AlookDashboardSheetSurface
        openNonce={2}
        page={{ ...DASH_PAGE, id: "pg_dash_neterr" }}
        open
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(t) => <span>{t}</span>}
        shareTrigger={() => null}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText("Could not open page")).toBeTruthy()
    })
  })

  it("clears refresh spinner cleanly when POST /send fails", async () => {
    vi.spyOn(apiClient, "apiFetch").mockImplementation(async (url, init) => {
      if (String(url).includes("/doc")) return makeDocPayload({ id: "pg_dash_senderr" })
      if (String(url).includes("/state")) return { version: 0, updatedAt: null, state: {} }
      if (String(url).includes("/send") && init?.method === "POST") throw new Error("Bot offline")
      throw new Error(`Unexpected: ${String(url)}`)
    })

    renderCommunity(
      <AlookDashboardSheetSurface
        openNonce={1}
        page={{ ...DASH_PAGE, id: "pg_dash_senderr" }}
        open
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(t) => <span>{t}</span>}
        shareTrigger={() => null}
      />,
    )

    const refreshBtn = await waitFor(() => screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement)
    fireEvent.click(refreshBtn)
    await waitFor(() => {
      expect(refreshBtn.disabled).toBe(false)
    })
  })
})
