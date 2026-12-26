import { describe, expect, it } from "vitest";
import {
  DASHBOARD_FILTER_ALL, computeChartWidget, computeMetricWidget, computeProgressWidget, computeTableWidget,
  defaultDashboardWidgetSpan, encodeDashboardCardExcerpt, filterDashboardDatasets,
  formatDashboardUpdated, formatDashboardValue, getDashboardFilterOptions, initialDashboardFilters,
  isNumericDashboardColumn, parseDashboardCardExcerpt, parseDashboardContent, safeHttpUrl,
  type DashboardChartWidget, type DashboardContent, type DashboardMetricWidget, type DashboardTableWidget,
} from "./dashboard";

const metricW = (id: string, value: string, extra?: Partial<DashboardMetricWidget>): DashboardMetricWidget =>
  ({ id, type: "metric", dataset: "sales", value, ...extra });

const BASE: DashboardContent = {
  description: "Weekly product and revenue telemetry.",
  filters: [
    { id: "region", label: "Region", field: "region", type: "select" },
    { id: "q", label: "Search", type: "search" },
  ],
  datasets: {
    sales: {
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
    metricW("m-mrr", "mrr", { title: "Total MRR", compareBy: "quarter", changeLabel: "vs Q1" }),
    metricW("m-churn", "churn", { title: "Churn Rate", aggregate: "avg", compareBy: "quarter", higherIsBetter: false }),
    metricW("m-lat", "latency", { title: "P95 Latency", aggregate: "avg", compareBy: "quarter", higherIsBetter: false }),
    { id: "b-rev", type: "bar", title: "MRR by Quarter", dataset: "sales", x: "quarter", y: ["mrr"], seriesBy: "region", stacked: true },
    { id: "p-goals", type: "progress", title: "Goals", dataset: "sales", x: "region", value: "mrr", target: "target" },
    { id: "t-sales", type: "table", title: "Sales Table", dataset: "sales", sortBy: { key: "mrr", direction: "desc" } },
    { id: "note", type: "text", title: "Summary", text: "Strong Q2 expansion." },
  ],
};

describe("dashboard schema, security guards, formatting, and filtering", () => {
  it("parses valid JSON and rejects unknown keys, duplicates, prototype keys, bad URLs, and bounds", () => {
    expect(parseDashboardContent(JSON.stringify(BASE)).ok).toBe(true);
    expect(parseDashboardContent("{bad-json").ok).toBe(false);
    expect(parseDashboardContent(JSON.stringify({ ...BASE, extra: true })).ok).toBe(false);

    const badSales = (over: Record<string, unknown>) => ({
      ...BASE, datasets: { sales: { ...BASE.datasets.sales!, ...over } },
    });
    const cases: Array<[unknown, string]> = [
      [{ ...BASE, filters: [{ id: "dup", label: "A", field: "region" }, { id: "dup", label: "B", field: "q" }] }, "Duplicate filter id"],
      [{ ...BASE, filters: [{ id: "nf", label: "Missing field", type: "select" }] }, 'Select filter requires "field"'],
      [{ ...BASE, widgets: [BASE.widgets[6]!, BASE.widgets[6]!] }, "Duplicate widget id"],
      [{ ...BASE, widgets: [metricW("w1", "mrr", { dataset: "missing" })] }, "Unknown dataset"],
      [{ ...BASE, widgets: [metricW("w1", "mrr", { dataset: "toString" })] }, "Unknown dataset"],
      [{ ...BASE, datasets: { ...BASE.datasets, constructor: BASE.datasets.sales } }, "Forbidden dataset key"],
      [{ ...BASE, filters: [{ id: "constructor", label: "Bad", field: "region" }] }, "Forbidden key"],
      [badSales({ columns: [{ key: "v", label: "V", type: "currency", currency: "123" }] }), "Currency"],
      [badSales({ columns: [{ key: "v", label: "V", type: "number", unit: "u".repeat(25) }] }), "unit"],
      [badSales({ sources: [{ label: "Bad", url: "javascript:alert(1)" }] }), "http or https"],
      [badSales({ sources: [{ label: "Bad", url: "data:text/html,hi" }] }), "http or https"],
      [{ ...BASE, widgets: Array.from({ length: 41 }, (_, i) => ({ id: `n${i}`, type: "text", text: "hi" })) }, "widgets"],
      [badSales({ rows: [["Q1", "x".repeat(1_001)]] }), "rows"],
      [badSales({ rows: [Array.from({ length: 51 }, () => 1)] }), "rows"],
      [badSales({ columns: [{ key: "a", label: "A" }, { key: "a", label: "B" }] }), "Duplicate column key"],
      [{ ...BASE, widgets: [{ id: "b1", type: "bar", dataset: "sales", x: "quarter", y: ["mrr", "mrr"] }] }, "Duplicate chart y key"],
      [{ ...BASE, widgets: [{ id: "t1", type: "table", dataset: "sales", columns: ["mrr", "mrr"] }] }, "Duplicate table column"],
    ];
    for (const [payload, expected] of cases) {
      const res = parseDashboardContent(JSON.stringify(payload));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain(expected);
    }
    const protoRaw = '{"datasets":{" __proto__ ":{"columns":[{"key":"k","label":"K"}],"rows":[]}},'
      + '"widgets":[{"id":"w","type":"text","text":"x"}]}';
    expect(parseDashboardContent(protoRaw).ok).toBe(false);

    const lowerCcy = parseDashboardContent(JSON.stringify(
      badSales({ columns: [{ key: "mrr", label: "MRR", type: "currency", currency: "eur" }], rows: [[10]] }),
    ));
    expect(lowerCcy.ok).toBe(true);
    if (lowerCcy.ok) expect(lowerCcy.data.datasets.sales?.columns[0]?.currency).toBe("EUR");
  });

  it("formats values safely without RangeError on compact+decimals or invalid currency", () => {
    type FmtArgs = Parameters<typeof formatDashboardValue>;
    const cases: Array<[FmtArgs[0], FmtArgs[1], string]> = [
      [null, undefined, "—"], [undefined, undefined, "—"], ["", undefined, "—"],
      [Infinity, undefined, "—"], [Number.NaN, undefined, "—"], [-0, undefined, "0"],
      [true, undefined, "Yes"], [false, undefined, "No"], ["NA", undefined, "NA"],
      [0, { format: "currency", currency: "USD" }, "$0"],
      [180000, { format: "currency", currency: "USD", compact: true }, "$180K"],
      [25000, { format: "currency", currency: "USD", decimals: 2, compact: true }, "$25K"],
      [1234, { format: "currency", currency: "$$$", decimals: 2 }, "1234.00"],
      [0.245, { format: "percent" }, "24.5%"], [2.4, { format: "percent" }, "2.4%"],
      [106, { format: "number", unit: "ms" }, "106ms"],
    ];
    for (const [val, opts, expected] of cases) expect(formatDashboardValue(val, opts)).toBe(expected);
    expect(formatDashboardUpdated("2026-12-26T13:15:00Z")).toContain("UTC");
    expect(formatDashboardUpdated("not-a-date")).toBe("not-a-date");
    expect(formatDashboardUpdated(null)).toBeUndefined();
    expect(safeHttpUrl("https://alook.ai/a")).toBe("https://alook.ai/a");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(isNumericDashboardColumn("currency")).toBe(true);
    expect(isNumericDashboardColumn("text")).toBe(false);
    expect(defaultDashboardWidgetSpan(BASE.widgets[0]!)).toBe(3);
    expect(defaultDashboardWidgetSpan(BASE.widgets[3]!)).toBe(6);
    expect(defaultDashboardWidgetSpan(BASE.widgets[5]!)).toBe(12);
  });

  it("initializes, caps filter options at 200, filters rows, and distinguishes literal 'all'", () => {
    expect(initialDashboardFilters(BASE.filters)).toEqual({ region: DASHBOARD_FILTER_ALL, q: "" });
    expect(getDashboardFilterOptions(BASE.datasets, "region")).toEqual(["EU", "NA"]);
    const manyDs = {
      d: { columns: [{ key: "k", label: "K" }], rows: Array.from({ length: 260 }, (_, i) => [`opt-${i}`]) },
    };
    expect(getDashboardFilterOptions(manyDs, "k")).toHaveLength(200);
    const ds = BASE.datasets.sales!;
    const filt = (filters: DashboardContent["filters"], state: Record<string, string>) =>
      filterDashboardDatasets({ sales: ds }, filters, state).sales;
    expect(filt(BASE.filters, { region: DASHBOARD_FILTER_ALL, q: "" })).toHaveLength(4);
    expect(filt(BASE.filters, { region: "EU", q: "" })).toHaveLength(2);
    expect(filt(BASE.filters, { region: DASHBOARD_FILTER_ALL, q: "q2" })).toHaveLength(2);
    expect(filt([{ id: "toString", label: "R", field: "region", type: "select" }], {})).toHaveLength(4);
    const dsWithAll = { columns: [{ key: "tag", label: "Tag", type: "text" as const }], rows: [["all"], ["custom"]] };
    const f = [{ id: "tag", label: "Tag", field: "tag", type: "select" as const }];
    expect(filterDashboardDatasets({ t: dsWithAll }, f, { tag: DASHBOARD_FILTER_ALL }).t).toHaveLength(2);
    expect(filterDashboardDatasets({ t: dsWithAll }, f, { tag: "all" }).t).toEqual([["all"]]);
  });
});

describe("dashboard pure TS computations and 0ms chat card excerpt", () => {
  it("computes metric aggregates, deltas, percent-point scale, and higherIsBetter polarity", () => {
    const ds = BASE.datasets.sales!;
    expect(computeMetricWidget(BASE.widgets[0] as DashboardMetricWidget, ds, ds.rows)).toMatchObject({
      formattedValue: "$180K", deltaText: "+20.0%", direction: "up", positive: true,
    });
    expect(computeMetricWidget(BASE.widgets[1] as DashboardMetricWidget, ds, ds.rows)).toMatchObject({
      formattedValue: "1.9%", deltaText: "-0.4pp", direction: "down", positive: true,
    });
    expect(computeMetricWidget(BASE.widgets[2] as DashboardMetricWidget, ds, ds.rows)).toMatchObject({
      formattedValue: "115ms", direction: "down", positive: true,
    });
    expect(computeMetricWidget(metricW("c", "mrr", { aggregate: "count" }), ds, ds.rows))
      .toMatchObject({ formattedValue: "$4", deltaText: null, direction: "flat" });
    const fracDs = {
      columns: [{ key: "p", label: "P" }, { key: "r", label: "R", type: "percent" as const }],
      rows: [["A", 0.2], ["B", 0.25]],
    };
    expect(computeMetricWidget(metricW("f", "r", { compareBy: "p", higherIsBetter: false }), fracDs, fracDs.rows))
      .toMatchObject({ deltaText: "+5.0pp", positive: false });
    const zeroDs = { columns: [{ key: "p", label: "P" }, { key: "v", label: "V", type: "number" as const }], rows: [["A", 0], ["B", 15]] };
    expect(computeMetricWidget(metricW("z", "v", { compareBy: "p" }), zeroDs, zeroDs.rows).deltaText).toBe("+15");
    expect(computeMetricWidget(metricW("s", "mrr", { compareBy: "quarter" }), ds, ds.rows.slice(0, 2)))
      .toMatchObject({ formattedValue: "$150K", deltaText: null });
  });

  it("computes charts, progress (including Infinity guard), and capped sortable tables", () => {
    const sales = BASE.datasets.sales!;
    expect(computeChartWidget(BASE.widgets[3] as DashboardChartWidget, sales, sales.rows)).toMatchObject({
      categories: ["Q1", "Q2"],
      series: [{ label: "NA", values: [100000, 120000] }, { label: "EU", values: [50000, 60000] }],
    });
    const multiY = computeChartWidget(
      { id: "l", type: "line", dataset: "sales", x: "quarter", y: ["mrr", "latency"] }, sales, sales.rows,
    );
    expect(multiY.series.map((s) => s.label)).toEqual(["MRR", "Latency"]);

    const wideDs = {
      columns: [{ key: "x", label: "X" }, { key: "s", label: "S" }, { key: "v", label: "V", type: "number" as const }],
      rows: Array.from({ length: 260 }, (_, i) => [`c${i}`, `s${i % 30}`, i]),
    };
    const capped = computeChartWidget(
      { id: "w", type: "bar", dataset: "wide", x: "x", y: ["v"], seriesBy: "s" }, wideDs, wideDs.rows,
    );
    expect(capped.categories).toHaveLength(200);
    expect(capped.series).toHaveLength(20);
    const progress = computeProgressWidget(
      BASE.widgets[4] as Extract<DashboardContent["widgets"][number], { type: "progress" }>, sales, sales.rows,
    );
    expect(progress[0]).toMatchObject({ label: "NA", ratio: 1, formattedValue: "$220K", formattedTarget: "$220K" });
    expect(progress[1]?.ratio).toBe(0);
    const ov = {
      columns: [{ key: "g", label: "G" }, { key: "v", label: "V", type: "number" as const }],
      rows: [["A", 1e308], ["A", 1e308]],
    };
    expect(computeProgressWidget({ id: "p-inf", type: "progress", dataset: "o", x: "g", value: "v", target: "v" }, ov, ov.rows)[0])
      .toEqual({ label: "A", ratio: 0, formattedValue: "—", formattedTarget: "—" });

    expect(computeTableWidget({ id: "t-cap", type: "table", dataset: "wide" }, wideDs, wideDs.rows).rows).toHaveLength(100);
    const asc = computeTableWidget(
      { id: "t2", type: "table", dataset: "sales", columns: ["region", "mrr", "mrr", "unknown"] },
      sales, [...sales.rows, ["Q3", null, null, null, null, null, null]], { key: "region", direction: "asc" },
    );
    expect(asc.columns.map((c) => c.key)).toEqual(["region", "mrr"]);
    expect(asc.rows[0]?.[1]).toBe("EU");
    expect(asc.rows.at(-1)?.[1]).toBeNull();
  });

  it("encodes and round-trips up to 4 KPIs within 240 chars and parses linearly", () => {
    const excerpt = encodeDashboardCardExcerpt(BASE);
    expect(excerpt!.length).toBeLessThanOrEqual(240);
    const parsed = parseDashboardCardExcerpt(excerpt);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toEqual({ label: "Total MRR", formattedValue: "$180K", deltaText: "+20.0%", deltaDirection: "up", positive: true });
    expect(parsed[1]).toEqual({ label: "Churn Rate", formattedValue: "1.9%", deltaText: "-0.4pp", deltaDirection: "down", positive: true });
    expect(parseDashboardCardExcerpt("Latency: 210ms △+25.0% · Revenue: $90K ▼-10.0% · NPS: 62 •0.0% · Plain: 42")).toEqual([
      { label: "Latency", formattedValue: "210ms", deltaText: "+25.0%", deltaDirection: "up", positive: false },
      { label: "Revenue", formattedValue: "$90K", deltaText: "-10.0%", deltaDirection: "down", positive: false },
      { label: "NPS", formattedValue: "62", deltaText: "0.0%", deltaDirection: "flat", positive: undefined },
      { label: "Plain", formattedValue: "42" },
    ]);
    expect(parseDashboardCardExcerpt(`Adversarial: ${"a ".repeat(2000)}`)).toHaveLength(1);
    expect(parseDashboardCardExcerpt("Plain narrative description with no KPIs")).toEqual([]);
    const longDesc = { description: "A".repeat(300), datasets: BASE.datasets, widgets: [BASE.widgets[6]!] };
    expect(encodeDashboardCardExcerpt(longDesc, 40)).toBe(`${"A".repeat(39)}…`);
  });
});
