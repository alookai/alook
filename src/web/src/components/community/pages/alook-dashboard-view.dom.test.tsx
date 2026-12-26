import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import type { CellValue, DashboardContent, DashboardMetricWidget } from "@alook/shared/dashboard"
import { AlookDashboardView } from "./alook-dashboard-view"

const metricW = (id: string, title: string, value: string, extra?: Partial<DashboardMetricWidget>): DashboardMetricWidget =>
  ({ id, type: "metric", title, dataset: "metrics", value, compareBy: "quarter", ...extra })

const FIXTURE: DashboardContent = {
  description: "Weekly revenue and pipeline pulse.",
  filters: [
    { id: "region", label: "Region", field: "region", type: "select" },
    { id: "search", label: "Search accounts", type: "search" },
  ],
  datasets: {
    metrics: {
      asOf: "Dec 26 · 13:00 UTC",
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
    metricW("k1", "Total MRR", "mrr", { changeLabel: "vs Q1" }),
    metricW("k2", "Latency", "latency", { aggregate: "avg", higherIsBetter: false }),
    { id: "c-bar", type: "bar", title: "Revenue Bar", dataset: "metrics", x: "quarter", y: ["mrr", "target"], stacked: true },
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

  it("renders all widget types, sticky table viewport, filtering, sort, and preserves state on live data updates", () => {
    const onFilterChange = vi.fn()
    const view = render(
      <AlookDashboardView title="Q4 Product Pulse" content={FIXTURE} dashboardId="dash-1" onFilterChange={onFilterChange} />,
    )
    expect(screen.getAllByText("$180K").length).toBeGreaterThan(0)
    expect(screen.getByText("105 ms").textContent).toBe("105\u00A0ms")
    expect(screen.getByText("NA beat target cleanly.")).toBeTruthy()
    expect(document.querySelector('[data-slot="table-container"] [data-slot="scroll-area-viewport"]')?.className).toContain("max-h-95")
    const pieFills = Array.from(document.querySelectorAll(".recharts-pie-sector path, path.recharts-pie-sector"))
      .map((el) => el.getAttribute("fill"))
    expect(pieFills).toEqual(expect.arrayContaining(["var(--tn-blue)", "var(--tn-sage)"]))

    fireEvent.click(screen.getByRole("tab", { name: "EU" }))
    expect(onFilterChange).toHaveBeenCalledWith("tabs")
    const updated = withRows([
      ["Q1", "NA", 100000, 90000, 140], ["Q1", "EU", 50000, 60000, 150],
      ["Q2", "NA", 200000, 110000, 95], ["Q2", "EU", 75000, 70000, 105],
    ])
    view.rerender(<AlookDashboardView title="Q4 Product Pulse" content={updated} dashboardId="dash-1" onFilterChange={onFilterChange} />)
    expect(screen.getAllByText("$75K").length).toBeGreaterThan(0)

    fireEvent.change(screen.getByLabelText("Search accounts"), { target: { value: "no-match" } })
    expect(screen.getByText("No matching rows")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }))
    expect(screen.getAllByText("$275K").length).toBeGreaterThan(0)

    const cellsBefore = screen.getAllByRole("cell").map((c) => c.textContent)
    fireEvent.click(screen.getByRole("button", { name: "MRR" }))
    expect(screen.getAllByRole("cell").map((c) => c.textContent)[2]).not.toBe(cellsBefore[2])
  })

  it("uses Select for >4 options, isolates literal 'all', caps global table cells, and guards Pie/Progress Infinity", () => {
    const many = withRows(["NA", "EU", "APAC", "LATAM", "MEA"].map((r) => ["Q1", r, 10, 10, 10]))
    const view = render(<AlookDashboardView title="Global Pulse" content={many} />)
    expect(screen.getByRole("combobox", { name: "Region" })).toBeTruthy()
    view.unmount()

    const withAll = withRows([["Q1", "all", 40000, 30000, 80], ["Q1", "NA", 60000, 50000, 90]])
    const allView = render(<AlookDashboardView title="Literal All" content={withAll} />)
    fireEvent.click(screen.getByRole("tab", { name: "all" }))
    expect(screen.getAllByText("$40K").length).toBeGreaterThan(0)
    allView.unmount()

    const cols = Array.from({ length: 50 }, (_, i) => ({
      key: `c${i}`, label: `C${i}`, type: (i === 0 ? "text" : "number") as "text" | "number",
    }))
    const bigRows = Array.from({ length: 50 }, (_, r) => [`r${r}`, ...Array.from({ length: 49 }, () => r)])
    const bigContent: DashboardContent = {
      datasets: {
        big: { columns: cols, rows: bigRows },
        inf: { columns: [{ key: "g", label: "G" }, { key: "v", label: "V", type: "number" }], rows: [["A", 1e308], ["A", 1e308]] },
      },
      widgets: [
        ...["t1", "t2", "t3", "t4", "t5"].map((id) => ({ id, type: "table" as const, dataset: "big" })),
        { id: "pie", type: "pie", dataset: "inf", x: "g", y: ["v"] },
        { id: "prog", type: "progress", dataset: "inf", x: "g", value: "v", target: "v" },
      ],
    }
    const { container } = render(<AlookDashboardView title="Budget Guard" content={bigContent} />)
    expect(screen.getByText("Showing 0 of 50 rows")).toBeTruthy()
    expect(container.textContent).not.toContain("NaN")
  })

  it("reserves top clearance only when hasCornerActions is enabled and scales KPIs with @container queries", () => {
    const publicView = render(
      <AlookDashboardView title="Public Pulse" content={FIXTURE} updatedLabel="Dec 26, 12:27 UTC" />,
    )
    const publicInner = publicView.container.querySelector("header")!.parentElement!
    expect(publicInner).toHaveClass("pt-6", "@xl:pt-9", "pb-6", "@xl:pb-9")
    expect(publicInner).not.toHaveClass("pt-20", "sm:pt-18", "@xl:pt-18")
    const badge = screen.getByText("Updated · Dec 26, 12:27 UTC")
    expect(badge).toHaveClass("truncate", "leading-snug")
    expect(badge.closest('[data-slot="badge"]')).toHaveClass("max-w-full", "min-w-0")
    const metricVal = screen.getByText("105 ms")
    expect(metricVal.textContent).toBe("105\u00A0ms")
    expect(metricVal).toHaveClass("text-xl", "@3xs:text-2xl", "@2xs:text-3xl")
    expect(metricVal).not.toHaveClass("sm:text-3xl")
    expect(metricVal.closest('[data-slot="card"]')).toHaveClass("@container")
    expect(screen.getByText("Region Mix").closest('[data-slot="card"]')).toHaveClass("@container")
    publicView.unmount()

    const sheetView = render(
      <AlookDashboardView title="Sheet Pulse" content={FIXTURE} updatedLabel="Dec 26, 12:27 UTC" hasCornerActions />,
    )
    const sheetInner = sheetView.container.querySelector("header")!.parentElement!
    expect(sheetInner).toHaveClass("pt-20", "sm:pt-18", "@xl:pt-18", "pb-6", "@xl:pb-9")
    expect(sheetInner).not.toHaveClass("pt-6", "@xl:pt-9")
  })
})
