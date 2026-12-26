import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import type { CellValue, DashboardContent, DashboardMetricWidget } from "@alook/shared/dashboard"
import { AlookDashboardView } from "./alook-dashboard-view"

const metricW = (id: string, title: string, value: string, extra?: Partial<DashboardMetricWidget>): DashboardMetricWidget =>
  ({ id, type: "metric", title, dataset: "metrics", value, compare: "previous", ...extra })

const FIXTURE: DashboardContent = {
  description: "Weekly revenue and pipeline pulse.",
  filters: [
    { id: "region", label: "Region", field: "region", type: "select" },
    { id: "search", label: "Search accounts", field: "*", type: "search" },
  ],
  refresh: { label: "Refresh", prompt: "Pull latest numbers" },
  datasets: {
    metrics: {
      asOf: "Dec 26 · 13:00 UTC",
      sources: [{ label: "Stripe", url: "https://stripe.com" }, { label: "CRM" }],
      columns: [
        { key: "quarter", label: "Quarter", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "mrr", label: "MRR", type: "currency", currency: "USD" },
        { key: "target", label: "Target", type: "currency", currency: "USD" },
        { key: "latency", label: "Latency", type: "number", unit: "ms" },
      ],
      rows: [
        ["Q1", "NA", 100000, 90000, 140], ["Q1", "EU", 50000, 60000, 150],
        ["Q2", "NA", 120000, 110000, 100], ["Q2", "EU", 60000, 70000, 110],
      ],
    },
  },
  widgets: [
    metricW("k1", "Total MRR", "mrr", { compareField: "quarter", changeLabel: "vs Q1" }),
    metricW("k2", "Latency", "latency", { aggregate: "avg", higherIsBetter: false }),
    { id: "c-bar", type: "bar", title: "Revenue Bar", dataset: "metrics", x: "quarter", y: ["mrr", "target"], stacked: true },
    { id: "c-hbar", type: "bar", title: "Horizontal Bar", dataset: "metrics", x: "region", y: ["mrr"], horizontal: true },
    { id: "c-area", type: "area", title: "Area Trend", dataset: "metrics", x: "quarter", y: ["mrr"] },
    { id: "c-line", type: "line", title: "Line Trend", dataset: "metrics", x: "quarter", y: ["latency"] },
    { id: "c-pie", type: "pie", title: "Region Mix", dataset: "metrics", x: "region", y: ["mrr"] },
    { id: "c-prog", type: "progress", title: "Goal Progress", dataset: "metrics", x: "region", value: "mrr", target: "target" },
    { id: "c-tbl", type: "table", title: "Accounts Table", dataset: "metrics", sortBy: { key: "mrr", direction: "desc" } },
    { id: "c-note", type: "text", title: "Exec Note", text: "NA beat target cleanly." },
  ],
}

const withRows = (rows: CellValue[][]): DashboardContent => ({
  ...FIXTURE, datasets: { metrics: { ...FIXTURE.datasets.metrics!, rows } },
})

describe("AlookDashboardView", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 400, height: 240, top: 0, left: 0, bottom: 240, right: 400, x: 0, y: 0, toJSON: () => ({}),
    })
  })

  it("renders all 8 widget types, handles Tabs/Search/Clear filtering, table sorting, and Refresh", () => {
    const onRefresh = vi.fn()
    const onFilterChange = vi.fn()
    const props = { title: "Q4 Product Pulse", content: FIXTURE, schemaKey: "v1", onRefresh, onFilterChange }
    render(<AlookDashboardView {...props} />)
    expect(screen.getByText("Q4 Product")).toBeTruthy()
    expect(screen.getByText("Pulse")).toBeTruthy()
    expect(screen.getAllByText("$180K").length).toBeGreaterThan(0)
    expect(screen.getByText("105ms")).toBeTruthy()
    expect(screen.getByText("NA beat target cleanly.")).toBeTruthy()
    const stripeLink = screen.getAllByRole("link", { name: "Stripe" })[0]
    expect(stripeLink?.getAttribute("target")).toBe("_blank")
    expect(stripeLink?.getAttribute("rel")).toBe("noopener noreferrer")
    expect(document.querySelector('[data-slot="table-container"] [data-slot="scroll-area-viewport"]')?.className).toContain("max-h-95")
    fireEvent.click(screen.getByRole("tab", { name: "EU" }))
    expect(onFilterChange).toHaveBeenCalledWith("tabs")
    expect(screen.getAllByText("$60K").length).toBeGreaterThan(0)
    fireEvent.change(screen.getByLabelText("Search accounts"), { target: { value: "no-such-match" } })
    expect(onFilterChange).toHaveBeenCalledWith("search")
    expect(screen.getByText("No matching rows")).toBeTruthy()
    expect(screen.getAllByText("No matching data").length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }))
    expect(onFilterChange).toHaveBeenCalledWith("clear")
    expect(screen.getAllByText("$180K").length).toBeGreaterThan(0)
    const cellsBefore = screen.getAllByRole("cell").map((c) => c.textContent)
    fireEvent.click(screen.getByRole("button", { name: "MRR" }))
    expect(screen.getAllByRole("cell").map((c) => c.textContent)[2]).not.toBe(cellsBefore[2])
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it("preserves active filters across live dataset pushes and resets filters when schemaKey changes", () => {
    const view = render(<AlookDashboardView title="Pulse" content={FIXTURE} schemaKey="etag-1" />)
    fireEvent.click(screen.getByRole("tab", { name: "EU" }))
    expect(screen.getAllByText("$60K").length).toBeGreaterThan(0)
    const updated = withRows([
      ["Q1", "NA", 100000, 90000, 140], ["Q1", "EU", 50000, 60000, 150],
      ["Q2", "NA", 200000, 110000, 95], ["Q2", "EU", 75000, 70000, 105],
    ])
    view.rerender(<AlookDashboardView title="Pulse" content={updated} schemaKey="etag-1" />)
    expect(screen.getAllByText("$75K").length).toBeGreaterThan(0)
    view.rerender(<AlookDashboardView title="Pulse" content={updated} schemaKey="etag-2" />)
    expect(screen.getAllByText("$275K").length).toBeGreaterThan(0)
  })
  it("falls back to Select for >4 options and isolates real 'all' values from synthetic All tab", () => {
    const many = withRows(["NA", "EU", "APAC", "LATAM", "MEA"].map((r) => ["Q1", r, 10, 10, 10]))
    const view = render(<AlookDashboardView title="Global Pulse" content={many} />)
    expect(screen.getByRole("combobox", { name: "Region" })).toBeTruthy()
    view.unmount()
    const withLiteralAll = withRows([["Q1", "all", 40000, 30000, 80], ["Q1", "NA", 60000, 50000, 90]])
    const litView = render(<AlookDashboardView title="Literal All" content={withLiteralAll} />)
    expect(screen.getAllByText("$100K").length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole("tab", { name: "all" }))
    expect(screen.getAllByText("$40K").length).toBeGreaterThan(0)
    litView.unmount()
  })
  it("enforces global client table cell budget and guards Pie/Progress against Infinity NaN%", () => {
    const cols = Array.from({ length: 25 }, (_, i) => ({
      key: `c${i}`, label: `C${i}`, type: (i === 0 ? "text" : "number") as "text" | "number",
    }))
    const bigRows = Array.from({ length: 180 }, (_, r) => [`r${r}`, ...Array.from({ length: 24 }, () => r)])
    const bigContent: DashboardContent = {
      datasets: {
        big: { columns: cols, rows: bigRows },
        inf: { columns: [{ key: "g", label: "G" }, { key: "v", label: "V", type: "number" }], rows: [["A", 1e308], ["A", 1e308]] },
      },
      widgets: [
        ...["t1", "t2", "t3", "t4"].map((id) => ({ id, type: "table" as const, dataset: "big" })),
        { id: "pie", type: "pie", dataset: "inf", x: "g", y: ["v"] },
        { id: "prog", type: "progress", dataset: "inf", x: "g", value: "v", target: "v" },
      ],
    }
    const { container } = render(<AlookDashboardView title="Budget Guard" content={bigContent} />)
    expect(screen.getByText("Showing 40 of 180 rows")).toBeTruthy()
    expect(screen.getByText("Showing 0 of 180 rows")).toBeTruthy()
    expect(container.textContent).not.toContain("NaN")
  })
})
