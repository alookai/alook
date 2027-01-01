import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import type { CellValue, DashboardContent, DashboardMetricWidget } from "@alook/shared/dashboard"
import { clearMermaidSvgCache } from "@/hooks/community/use-message-block-actions"
import * as streamdownPlugins from "@/lib/streamdown-plugins"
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

const LAYOUT_DIM_KEYS = ["clientWidth", "clientHeight", "offsetWidth", "offsetHeight"] as const

describe("AlookDashboardView", () => {
  const savedDescriptors = new Map<
    (typeof LAYOUT_DIM_KEYS)[number],
    PropertyDescriptor | undefined
  >()

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 400, height: 240, top: 0, left: 0, bottom: 240, right: 400, x: 0, y: 0, toJSON: () => ({}),
    })
    for (const key of LAYOUT_DIM_KEYS) {
      savedDescriptors.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key))
      Object.defineProperty(HTMLElement.prototype, key, {
        configurable: true,
        get: () => (key.endsWith("Width") ? 400 : 240),
      })
    }
  })

  afterEach(() => {
    for (const [key, desc] of savedDescriptors) {
      if (desc) {
        Object.defineProperty(HTMLElement.prototype, key, desc)
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key]
      }
    }
    savedDescriptors.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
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

  it("renders rich GFM and CJK-friendly Markdown inside text widgets with safe external links", () => {
    const richMarkdown = [
      "### Regional Highlights",
      "",
      "**North America** beat target with *steady* ~~legacy~~ `1.7%` churn.",
      "",
      "中文**加粗！**与~~删除！~~混排，" // cjk-fixture
        + "参见 [Playbook](https://alook.ai/blog) 和 [Ops](mailto:ops@alook.ai)。", // cjk-fixture
      "",
      "- **NA**: cleared target",
      "- **EU**: closing gap",
      "",
      "2. First ranked step",
      "3. Second ranked step",
      "",
      "- [x] Completed check",
      "- [ ] Pending check",
      "",
      "> Focus shifts to Europe.",
      "",
      "| Region | MRR |",
      "| --- | --- |",
      "| NA | $124K |",
      "",
      "---",
      "",
      "![Chart](https://alook.ai/diagram.png)",
      "",
      "```bash",
      "alook page write --id pg_1",
      "```",
      "",
      "```",
      "plain fenced block",
      "```",
    ].join("\n")

    const content: DashboardContent = {
      ...FIXTURE,
      widgets: [{ id: "rich-note", type: "text", title: "Executive Note", text: richMarkdown }],
    }
    const { container } = render(<AlookDashboardView title="Markdown Pulse" content={content} />)
    const root = container.querySelector('[data-dashboard-markdown="true"]')!
    expect(root).toBeTruthy()

    const heading = root.querySelector("h3")!
    expect(heading.textContent).toBe("Regional Highlights")
    expect(heading.hasAttribute("id")).toBe(false)

    expect(Array.from(root.querySelectorAll("strong")).map((el) => el.textContent)).toEqual(
      expect.arrayContaining(["North America", "加粗！", "NA", "EU"]), // cjk-fixture
    )
    expect(root.querySelector("em")?.textContent).toBe("steady")
    expect(Array.from(root.querySelectorAll("del")).map((el) => el.textContent)).toEqual(
      expect.arrayContaining(["legacy", "删除！"]), // cjk-fixture
    )
    expect(root.querySelector(":not(pre) > code")?.textContent).toBe("1.7%")
    expect(root.querySelectorAll("ul:not(.contains-task-list) > li")).toHaveLength(2)
    expect(root.querySelector("ol")?.getAttribute("start")).toBe("2")
    expect(root.querySelectorAll("ol > li")).toHaveLength(2)
    const checkboxes = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
    expect(checkboxes.map((box) => box.checked)).toEqual([true, false])
    expect(root.querySelector("blockquote")?.textContent).toContain("Focus shifts to Europe.")
    expect(root.querySelector('[data-slot="separator"]')).toBeTruthy()
    const safeImg = root.querySelector("img")
    expect(safeImg?.getAttribute("src")).toBe("https://alook.ai/diagram.png")
    expect(safeImg?.getAttribute("alt")).toBe("Chart")
    expect(safeImg?.getAttribute("referrerpolicy")).toBe("no-referrer")
    expect(safeImg?.getAttribute("loading")).toBe("lazy")
    expect(safeImg?.getAttribute("decoding")).toBe("async")

    const tableScroll = root.querySelector("table")?.closest('[data-slot="scroll-area-viewport"]')
    expect(tableScroll?.className).toContain("scroll-fade-x")
    expect(root.querySelector("th")?.textContent).toBe("Region")
    expect(root.querySelector("td")?.textContent).toBe("NA")

    const pres = root.querySelectorAll("pre")
    expect(pres).toHaveLength(2)
    expect(pres[0]?.textContent?.trim()).toBe("alook page write --id pg_1")
    expect(pres[0]?.closest('[data-slot="scroll-area-viewport"]')?.className).toContain("scroll-fade-x")
    expect(pres[1]?.textContent?.trim()).toBe("plain fenced block")

    const links = Array.from(root.querySelectorAll("a"))
    expect(links).toHaveLength(2)
    expect(links[0]?.getAttribute("href")).toBe("https://alook.ai/blog")
    expect(links[0]?.getAttribute("target")).toBe("_blank")
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer")
    expect(links[1]?.getAttribute("href")).toBe("mailto:ops@alook.ai")
    expect(links[1]?.getAttribute("target")).toBeNull()
    expect(links[1]?.getAttribute("rel")).toBeNull()
  })

  it("blocks XSS HTML injection and unsafe or non-external links while keeping plain text intact", () => {
    const hostile = [
      "<script>window.__xss=1</script>",
      "",
      'Inline <img src="x" onerror="window.__xss=2"> raw tag.',
      "",
      "[js](javascript:alert(1)) [data](data:text/html,boom) [rel](/c/channels) [hash](#top)",
      "",
      "![me](/api/community/me) ![proto](//evil.example/x.png) ![dataimg](data:image/png;base64,AA==)",
      "![bad](javascript:alert(1)) ![](https://alook.ai/c/preview)",
    ].join("\n")

    const content: DashboardContent = {
      ...FIXTURE,
      widgets: [
        { id: "hostile-note", type: "text", title: "Security Check", text: hostile },
        { id: "plain-note", type: "text", text: "First line.\n\nSecond paragraph." },
      ],
    }
    const { container } = render(<AlookDashboardView title="Security Pulse" content={content} />)
    const roots = container.querySelectorAll('[data-dashboard-markdown="true"]')
    expect(roots).toHaveLength(2)

    const hostileRoot = roots[0]!
    expect(hostileRoot.querySelector("script")).toBeNull()
    expect(hostileRoot.querySelector("img")).toBeNull()
    expect(hostileRoot.querySelectorAll("a")).toHaveLength(0)
    expect(hostileRoot.textContent).toContain("<script>window.__xss=1</script>")
    expect(hostileRoot.textContent).toContain("js")
    expect(hostileRoot.textContent).toContain("data")
    expect(hostileRoot.textContent).toContain("rel")
    expect(hostileRoot.textContent).toContain("hash")
    expect(hostileRoot.textContent).toContain("me")
    expect(hostileRoot.textContent).toContain("proto")
    expect(hostileRoot.textContent).toContain("dataimg")
    expect(hostileRoot.textContent).toContain("bad")

    const plainRoot = roots[1]!
    const paragraphs = Array.from(plainRoot.querySelectorAll("p")).map((p) => p.textContent)
    expect(paragraphs).toEqual(["First line.", "Second paragraph."])
  })

  it("displays truncated row summary when a table exceeds the client cell budget", () => {
    const columns = Array.from({ length: 250 }, (_, idx) => ({
      key: `c${idx}`,
      label: `Col ${idx}`,
      type: "text" as const,
    }))
    const rows = Array.from({ length: 50 }, (_, rIdx) =>
      columns.map((_, cIdx) => `R${rIdx}C${cIdx}`),
    )
    const content: DashboardContent = {
      datasets: { items: { columns, rows } },
      widgets: [{ id: "tbl", type: "table", title: "Wide table", dataset: "items" }],
    }
    render(<AlookDashboardView title="Inventory" content={content} />)
    expect(screen.getByText("Showing 40 of 50 rows")).toBeInTheDocument()
  })

  it("localizes note widget kickers and boolean table cells across locales", () => {
    const content: DashboardContent = {
      datasets: {
        flags: {
          columns: [
            { key: "name", label: "Flag", type: "text" },
            { key: "enabled", label: "Active", type: "boolean" },
          ],
          rows: [
            ["Rollout", true],
            ["Legacy", false],
          ],
        },
      },
      widgets: [
        { id: "note_1", type: "text", title: "Release Note", text: "Ready" },
        { id: "tbl_1", type: "table", title: "Flags", dataset: "flags" },
      ],
    }
    try {
      setLocale("zh-CN", { reload: false })
      const view = render(<AlookDashboardView title="Status" content={content} />)
      expect(view.getByText(m.community_pages_dashboard_bool_yes())).toBeInTheDocument()
      expect(view.getByText(m.community_pages_dashboard_bool_no())).toBeInTheDocument()
      expect(view.getByText(m.community_pages_dashboard_kicker_table())).toBeInTheDocument()
      view.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })

  it("lazily renders mermaid fences inside dashboard text widgets, skips loading when absent, and clears stale SVG on valid-to-invalid updates", async () => {
    clearMermaidSvgCache()
    const getMermaidSpy = vi.spyOn(streamdownPlugins.mermaid, "getMermaid").mockReturnValue({
      initialize: vi.fn(),
      render: vi.fn(async (_id: string, source: string) => {
        if (source.includes("INVALID")) throw new Error("Parse error")
        return { svg: '<svg viewBox="0 0 180 90"><text>Dashboard Flow</text></svg>' }
      }),
    })

    try {
      const noMermaid: DashboardContent = {
        ...FIXTURE,
        widgets: [{ id: "n0", type: "text", title: "Plain", text: "```ts\nconst ok = 1\n```" }],
      }
      const plainView = render(<AlookDashboardView title="Plain Dash" content={noMermaid} />)
      expect(plainView.container.querySelector('[data-streamdown="mermaid-block"]')).toBeNull()
      expect(getMermaidSpy).not.toHaveBeenCalled()
      plainView.unmount()

      const validMermaid: DashboardContent = {
        ...FIXTURE,
        widgets: [
          {
            id: "n1",
            type: "text",
            title: "Pipeline",
            text: "```mermaid\nflowchart LR\n  Ingest --> Serve\n```",
          },
        ],
      }
      const view = render(<AlookDashboardView title="Diagram Dash" content={validMermaid} dashboardId="dash-m" />)
      await waitFor(() => {
        expect(view.container.querySelector('[data-streamdown="mermaid"] svg')).not.toBeNull()
      })
      expect(view.getByRole("button", { name: "Copy diagram text" })).toBeInTheDocument()
      expect(view.getByRole("button", { name: "View fullscreen" })).toBeInTheDocument()

      const invalidMermaid: DashboardContent = {
        ...FIXTURE,
        widgets: [
          {
            id: "n1",
            type: "text",
            title: "Pipeline",
            text: "```mermaid\nflowchart INVALID >>>\n```",
          },
        ],
      }
      view.rerender(<AlookDashboardView title="Diagram Dash" content={invalidMermaid} dashboardId="dash-m" />)
      const alert = await waitFor(() => view.getByRole("alert"))
      expect(alert.textContent).toContain("Couldn't draw this diagram.")
      expect(view.container.querySelector('[data-streamdown="mermaid"] [role="img"] svg')).toBeNull()
      expect(view.container.querySelector("pre")?.textContent).toContain("flowchart INVALID >>>")
      view.unmount()
    } finally {
      getMermaidSpy.mockRestore()
      clearMermaidSvgCache()
    }
  })
})
