import { describe, expect, it } from "vitest";
import {
  computeChartWidget,
  computeMetricWidget,
  computeProgressWidget,
  computeTableWidget,
  DashboardContentSchema,
  encodeDashboardCardExcerpt,
  filterDashboardRows,
  formatDashboardValue,
  getDashboardFilterOptions,
  initialDashboardFilters,
  isDashboardStateFresh,
  mergeDashboardLiveState,
  parseDashboardCardExcerpt,
  parseDashboardContent,
  type DashboardChartWidget,
  type DashboardContent,
  type DashboardMetricWidget,
  type DashboardProgressWidget,
  type DashboardTableWidget,
} from "./dashboard";

const metricW = (id: string, value: string, extra?: Partial<DashboardMetricWidget>): DashboardMetricWidget =>
  ({ id, type: "metric", dataset: "sales", value, ...extra });

const BASE: DashboardContent = {
  description: "Weekly product and revenue telemetry.",
  filters: [
    { id: "region", label: "Region", field: "region", type: "select", default: "all" },
    { id: "q", label: "Search", field: "*", type: "search" },
  ],
  refresh: { label: "Refresh", prompt: "Update weekly metrics" },
  datasets: {
    sales: {
      title: "Quarterly Sales",
      asOf: "Dec 26 · 13:00 UTC",
      sources: [{ label: "Stripe", url: "https://stripe.com" }],
      columns: [
        { key: "quarter", label: "Quarter", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "mrr", label: "MRR", type: "currency", currency: "USD" },
        { key: "churn", label: "Churn", type: "percent" },
        { key: "latency", label: "Latency", type: "number", unit: "ms" },
        { key: "active", label: "Active", type: "boolean" },
        { key: "target", label: "Target", type: "currency", currency: "EUR" },
      ],
      rows: [
        ["Q1", "NA", 100000, 2.5, 140, true, 120000], ["Q1", "EU", 50000, 2.1, 160, false, 0],
        ["Q2", "NA", 120000, 2.0, 110, true, 100000], ["Q2", "EU", 60000, 1.8, 120, true, 0],
      ],
    },
  },
  widgets: [
    metricW("m-mrr", "mrr", { title: "Total MRR", compare: "previous", compareField: "quarter", changeLabel: "vs Q1" }),
    metricW("m-churn", "churn", { title: "Churn Rate", aggregate: "avg", compare: "previous", groupBy: "quarter", higherIsBetter: false }),
    metricW("m-lat", "latency", { title: "P95 Latency", aggregate: "avg", compare: "previous", higherIsBetter: false }),
    { id: "b-rev", type: "bar", title: "MRR by Quarter", dataset: "sales", x: "quarter", y: ["mrr"], seriesBy: "region", stacked: true },
    { id: "p-goals", type: "progress", title: "Goals", dataset: "sales", x: "region", value: "mrr", target: "target", currency: "EUR" },
    { id: "t-sales", type: "table", title: "Sales Table", dataset: "sales", sortBy: { key: "mrr", direction: "desc" }, limit: 3 },
    { id: "note", type: "text", title: "Summary", text: "Strong Q2 expansion." },
  ],
};

describe("dashboard schema, formatting, and filtering", () => {
  it("parses valid dashboard JSON and rejects unknown keys, duplicate ids, and bad dataset refs", () => {
    expect(parseDashboardContent(JSON.stringify(BASE)).ok).toBe(true);
    expect(parseDashboardContent("{bad-json").ok).toBe(false);
    expect(DashboardContentSchema.safeParse({ ...BASE, extra: true }).success).toBe(false);

    for (const [override, msg] of [
      [{ filters: [{ id: "dup", label: "A", field: "region" }, { id: "dup", label: "B", field: "quarter" }] }, "Duplicate filter id"],
      [{ widgets: [BASE.widgets[6]!, BASE.widgets[6]!] }, "Duplicate widget id"],
      [{ widgets: [metricW("w1", "mrr", { dataset: "missing" })] }, "Unknown dataset"],
    ] as const) {
      const res = DashboardContentSchema.safeParse({ ...BASE, ...override });
      expect(res.success).toBe(false);
      expect(res.error?.issues[0]?.message).toContain(msg);
    }
  });

  it("formats numbers, currencies, percents, booleans, units, and empty cells accurately", () => {
    for (const [val, opts, expected] of [
      [null, undefined, "—"], [undefined, undefined, "—"], ["", undefined, "—"],
      [true, undefined, "Yes"], [false, undefined, "No"], ["NA", undefined, "NA"],
      [0, { format: "currency" as const, currency: "USD" }, "$0"],
      [180000, { format: "currency" as const, currency: "USD", compact: true }, "$180K"],
      [0.245, { format: "percent" as const }, "24.5%"], [2.4, { format: "percent" as const }, "2.4%"],
      [106, { format: "number" as const, unit: "ms" }, "106ms"],
    ] as const) {
      expect(formatDashboardValue(val, opts)).toBe(expected);
    }
  });

  it("initializes, discovers options, and filters cross-dataset rows", () => {
    expect(initialDashboardFilters(BASE.filters)).toEqual({ region: "all", q: "" });
    expect(getDashboardFilterOptions(BASE.datasets, "region")).toEqual(["EU", "NA"]);
    const ds = BASE.datasets.sales!;
    expect(filterDashboardRows(ds, BASE.filters, { region: "all", q: "" })).toHaveLength(4);
    expect(filterDashboardRows(ds, BASE.filters, { region: "EU", q: "" })).toHaveLength(2);
    expect(filterDashboardRows(ds, BASE.filters, { region: "all", q: "q2" })).toHaveLength(2);
    expect(filterDashboardRows(ds, [{ id: "s", label: "Q", field: "quarter", type: "search" }], { s: "q1" })).toHaveLength(2);
  });
});

describe("dashboard pure TS computations", () => {
  it("computes metric aggregates, deltas, percent-point scale, and higherIsBetter polarity", () => {
    const ds = BASE.datasets.sales!;
    expect(computeMetricWidget(BASE.widgets[0] as DashboardMetricWidget, ds, ds.rows)).toMatchObject({
      value: 180000, formattedValue: "$180K", deltaText: "+20.0%", direction: "up", positive: true,
    });
    expect(computeMetricWidget(BASE.widgets[1] as DashboardMetricWidget, ds, ds.rows)).toMatchObject({
      formattedValue: "1.9%", deltaText: "-0.4pp", direction: "down", positive: true,
    });
    expect(computeMetricWidget(BASE.widgets[2] as DashboardMetricWidget, ds, ds.rows)).toMatchObject({
      formattedValue: "115ms", direction: "down", positive: true,
    });
    expect(computeMetricWidget(metricW("c", "mrr", { aggregate: "count" }), ds, ds.rows))
      .toMatchObject({ value: 4, deltaText: null, direction: "flat" });
    expect((["min", "max", "latest"] as const).map((aggregate) =>
      computeMetricWidget(metricW(aggregate, "mrr", { aggregate }), ds, ds.rows).value,
    )).toEqual([50000, 120000, 60000]);

    const fracDs = {
      columns: [{ key: "p", label: "P" }, { key: "r", label: "R", type: "percent" as const }],
      rows: [["A", 0.2], ["B", 0.25]],
    };
    const fracW = metricW("f", "r", { compare: "previous", higherIsBetter: false });
    expect(computeMetricWidget(fracW, fracDs, fracDs.rows)).toMatchObject({ deltaText: "+5.0pp", positive: false });
    const zeroDs = {
      columns: [{ key: "p", label: "P" }, { key: "v", label: "V", type: "number" as const }],
      rows: [["A", 0], ["B", 15]],
    };
    expect(computeMetricWidget(metricW("z", "v", { compare: "previous" }), zeroDs, zeroDs.rows).deltaText).toBe("+15");
    expect(computeMetricWidget(metricW("s", "mrr", { compare: "previous" }), ds, ds.rows.slice(0, 2)))
      .toMatchObject({ value: 150000, delta: null });
  });

  it("computes charts (seriesBy & multi-y), progress aggregation + format inheritance, and sortable tables", () => {
    const sales = BASE.datasets.sales!;
    expect(computeChartWidget(BASE.widgets[3] as DashboardChartWidget, sales, sales.rows)).toMatchObject({
      categories: ["Q1", "Q2"],
      series: [{ key: "NA", label: "NA", values: [100000, 120000] }, { key: "EU", label: "EU", values: [50000, 60000] }],
    });
    const multiY = computeChartWidget({ id: "l", type: "line", dataset: "sales", x: "quarter", y: ["mrr", "latency"] }, sales, sales.rows);
    expect(multiY.series.map((s) => s.label)).toEqual(["MRR", "Latency"]);
    expect(multiY.series[0]?.values).toEqual([150000, 180000]);

    const progress = computeProgressWidget(BASE.widgets[4] as DashboardProgressWidget, sales, sales.rows);
    expect(progress.items[0]).toMatchObject({
      label: "NA", value: 220000, target: 220000, formattedValue: "€220K", formattedTarget: "€220K",
    });
    expect(progress.items[1]?.ratio).toBe(0);

    const table = computeTableWidget(BASE.widgets[5] as DashboardTableWidget, sales, sales.rows);
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]?.[2]).toBe(120000);
    const asc = computeTableWidget(
      { id: "t2", type: "table", dataset: "sales", columns: ["region", "mrr", "unknown"] },
      sales,
      [...sales.rows, ["Q3", null, null, null, null, null, null]],
      { key: "region", direction: "asc" },
    );
    expect(asc.columns.map((c) => c.key)).toEqual(["region", "mrr"]);
    expect(asc.rows[0]?.[1]).toBe("EU");
    expect(asc.rows.at(-1)?.[1]).toBeNull();
  });
});

describe("live state freshness, merge, and 0ms chat card excerpt", () => {
  it("enforces Gate-0 #2 freshness and safely merges valid live datasets", () => {
    const docTs = "2026-12-26T12:00:00Z";
    for (const [live, doc, ok] of [
      [null, docTs, false],
      [{ state: {}, version: 0, updatedAt: "2026-12-26T13:00:00Z" }, docTs, false],
      [{ state: {}, version: 1, updatedAt: "2026-12-26T11:59:59Z" }, docTs, false],
      [{ state: {}, version: 1, updatedAt: docTs }, docTs, true],
      [{ state: {}, version: 1, updatedAt: null }, null, true],
      [{ state: {}, version: 1, updatedAt: null }, docTs, false],
    ] as const) {
      expect(isDashboardStateFresh(live, doc)).toBe(ok);
    }

    const merged = mergeDashboardLiveState(BASE, {
      asOf: "Dec 26 · 14:00 UTC",
      datasets: {
        sales: { ...BASE.datasets.sales!, asOf: undefined, rows: [["Q2", "NA", 250000, 1.5, 90, true, 200000]] },
        invalid: { bad: true },
      },
    });
    expect(merged.datasets.sales?.rows[0]?.[2]).toBe(250000);
    expect(merged.datasets.sales?.asOf).toBe("Dec 26 · 14:00 UTC");
    expect(merged.datasets.invalid).toBeUndefined();
    const partial = mergeDashboardLiveState(BASE, {
      asOf: "Dec 26 · 15:00 UTC",
      datasets: { sales: { rows: [["Q3", "NA", 310000, 1.2, 82, true, 220000]] } },
    });
    expect(partial.datasets.sales?.columns).toEqual(BASE.datasets.sales?.columns);
    expect(partial.datasets.sales?.rows[0]?.[2]).toBe(310000);
    expect(partial.datasets.sales?.asOf).toBe("Dec 26 · 15:00 UTC");
    expect(parseDashboardContent(JSON.stringify({ datasets: BASE.datasets }))).toEqual({
      ok: false,
      error: expect.stringMatching(/^widgets: /),
    });
    expect(mergeDashboardLiveState(BASE, null)).toBe(BASE);
  });

  it("encodes and round-trips up to 4 KPIs within 240 chars and falls back gracefully on plain text", () => {
    const excerpt = encodeDashboardCardExcerpt(BASE);
    expect(excerpt!.length).toBeLessThanOrEqual(240);
    const parsed = parseDashboardCardExcerpt(excerpt);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toEqual({ label: "Total MRR", formattedValue: "$180K", deltaText: "+20.0%", deltaDirection: "up", positive: true });
    expect(parsed[1]).toEqual({ label: "Churn Rate", formattedValue: "1.9%", deltaText: "-0.4pp", deltaDirection: "down", positive: true });
    expect(parsed[2]?.formattedValue).toBe("115ms");
    expect(parseDashboardCardExcerpt("Latency: 210ms △+25.0% · Revenue: $90K ▼-10.0% · NPS: 62 •0.0% · Plain: 42")).toEqual([
      { label: "Latency", formattedValue: "210ms", deltaText: "+25.0%", deltaDirection: "up", positive: false },
      { label: "Revenue", formattedValue: "$90K", deltaText: "-10.0%", deltaDirection: "down", positive: false },
      { label: "NPS", formattedValue: "62", deltaText: "0.0%", deltaDirection: "flat", positive: undefined },
      { label: "Plain", formattedValue: "42" },
    ]);
    expect(parseDashboardCardExcerpt("Plain narrative description with no KPIs")).toEqual([]);
    expect(parseDashboardCardExcerpt(undefined)).toEqual([]);
    expect(encodeDashboardCardExcerpt({ description: "A".repeat(300), datasets: BASE.datasets, widgets: [BASE.widgets[6]!] }, 40))
      .toBe(`${"A".repeat(39)}…`);
  });
});
