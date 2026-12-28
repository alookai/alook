import { describe, expect, it } from "vitest";
import {
  DASHBOARD_FILTER_ALL, computeChartWidget, computeMetricWidget, computeProgressWidget, computeTableWidget,
  defaultDashboardWidgetSpan, encodeDashboardCardExcerpt, filterDashboardDatasets,
  formatDashboardUpdated, formatDashboardValue, getDashboardFilterOptions,
  isNumericDashboardColumn, parseDashboardCardExcerpt, parseDashboardContent,
  type DashboardChartWidget, type DashboardContent, type DashboardMetricWidget,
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
  it("validates JSON and rejects unknown keys, duplicates, prototype keys, and bounds", () => {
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
      [{ ...BASE, widgets: [metricW("w1", "mrr", { dataset: "toString" })] }, "Unknown dataset"],
      [{ ...BASE, datasets: { ...BASE.datasets, constructor: BASE.datasets.sales } }, "Forbidden dataset key"],
      [{ ...BASE, filters: [{ id: "constructor", label: "Bad", field: "region" }] }, "Forbidden key"],
      [badSales({ columns: [{ key: "v", label: "V", type: "currency", currency: "123" }] }), "Currency"],
      [badSales({ columns: [{ key: "v", label: "V", type: "number", unit: "u".repeat(25) }] }), "unit"],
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
    expect(lowerCcy.ok && lowerCcy.data.datasets.sales?.columns[0]?.currency).toBe("EUR");
  });

  it("formats values safely and filters datasets with literal 'all' isolation", () => {
    expect(formatDashboardValue(null)).toBe("—");
    expect(formatDashboardValue(Infinity)).toBe("—");
    expect(formatDashboardValue(-0)).toBe("0");
    expect(formatDashboardValue(true)).toBe("Yes");
    expect(formatDashboardValue(false)).toBe("No");
    expect(formatDashboardValue(1234, { type: "currency", currency: "" })).toBe("1234");
    expect(formatDashboardValue(1234, { type: "number" })).toBe("1,234");
    expect(formatDashboardValue(1234, { type: "currency", currency: "" })).toBe("1234");
    expect(formatDashboardValue(180000, { type: "currency", currency: "USD" }, true)).toBe("$180K");
    expect(formatDashboardValue(1234, { type: "currency", currency: "$$$" })).toBe("1234");
    expect(formatDashboardValue(180000, { type: "currency", currency: "USD" }, true)).toBe("$180K");
    for (let i = 0; i < 70; i += 1) {
      const code = `X${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`;
      expect(formatDashboardValue(12, { type: "currency", currency: code })).toContain("12");
    }
    expect(formatDashboardValue(2.4, { type: "percent" })).toBe("2.4%");
    expect(formatDashboardValue(106, { type: "number", unit: "ms" })).toBe("106\u00A0ms");
    expect(formatDashboardValue(49, { type: "number", unit: "deals" })).toBe("49\u00A0deals");
    expect(formatDashboardValue(1.2, { type: "number", unit: "GB" })).toBe("1.2\u00A0GB");
    expect(formatDashboardValue(98, { type: "number", unit: "%" })).toBe("98%");
    expect(formatDashboardValue(37, { type: "number", unit: "°C" })).toBe("37°C");
    expect(formatDashboardValue(49, { type: "currency", currency: "USD", unit: "/mo" })).toBe("$49/mo");
    expect(formatDashboardValue(2.5, { type: "number", unit: "×" })).toBe("2.5×");
    expect(formatDashboardValue(3, { type: "number", unit: "x" })).toBe("3x");
    expect(formatDashboardValue(3, { type: "number", unit: "X" })).toBe("3X");
    expect(formatDashboardValue(49, { type: "number", unit: " deals" })).toBe("49 deals");
    expect(formatDashboardUpdated("2026-12-26T13:15:00Z")).toContain("UTC");
    expect(formatDashboardUpdated("not-a-date")).toBe("not-a-date");
    expect(formatDashboardUpdated(null)).toBeUndefined();
    expect(isNumericDashboardColumn("currency")).toBe(true);
    expect(isNumericDashboardColumn("text")).toBe(false);
    expect([
      defaultDashboardWidgetSpan(BASE.widgets[0]!),
      defaultDashboardWidgetSpan(BASE.widgets[3]!),
      defaultDashboardWidgetSpan(BASE.widgets[5]!),
    ]).toEqual([3, 6, 12]);

    expect(getDashboardFilterOptions(BASE.datasets, "region")).toEqual(["EU", "NA"]);
    const manyDs = { d: { columns: [{ key: "k", label: "K" }], rows: Array.from({ length: 260 }, (_, i) => [`opt-${i}`]) } };
    expect(getDashboardFilterOptions(manyDs, "k")).toHaveLength(200);
    const sales = BASE.datasets.sales!;
    expect(filterDashboardDatasets({ sales }, BASE.filters, { region: "EU", q: "" }).sales).toHaveLength(2);
    expect(filterDashboardDatasets({ sales }, BASE.filters, { region: DASHBOARD_FILTER_ALL, q: "q2" }).sales).toHaveLength(2);
    const dsAll = { columns: [{ key: "tag", label: "Tag", type: "text" as const }], rows: [["all"], ["custom"]] };
    const f = [{ id: "tag", label: "Tag", field: "tag", type: "select" as const }];
    expect(filterDashboardDatasets({ t: dsAll }, f, { tag: DASHBOARD_FILTER_ALL }).t).toHaveLength(2);
    expect(filterDashboardDatasets({ t: dsAll }, f, { tag: "all" }).t).toEqual([["all"]]);
  });
});

describe("dashboard computations and 0ms chat card excerpt", () => {
  it("computes metrics, charts, progress (Infinity-safe), and 50-row capped sortable tables", () => {
    const sales = BASE.datasets.sales!;
    expect(computeMetricWidget(BASE.widgets[0] as DashboardMetricWidget, sales, sales.rows)).toMatchObject({
      formattedValue: "$180K", deltaText: "+20.0%", direction: "up", positive: true,
    });
    expect(computeMetricWidget(BASE.widgets[1] as DashboardMetricWidget, sales, sales.rows)).toMatchObject({
      formattedValue: "1.9%", deltaText: "-0.4pp", direction: "down", positive: true,
    });
    expect(computeMetricWidget(metricW("c", "mrr", { aggregate: "count" }), sales, sales.rows))
      .toMatchObject({ formattedValue: "$4", deltaText: null, direction: "flat" });
    expect(computeChartWidget(BASE.widgets[3] as DashboardChartWidget, sales, sales.rows)).toMatchObject({
      categories: ["Q1", "Q2"],
      series: [{ label: "NA", values: [100000, 120000] }, { label: "EU", values: [50000, 60000] }],
    });
    expect(computeChartWidget({ id: "l", type: "line", dataset: "sales", x: "quarter", y: ["mrr", "latency"] }, sales, sales.rows)
      .series.map((s) => s.label)).toEqual(["MRR", "Latency"]);

    const wideDs = {
      columns: [{ key: "x", label: "X" }, { key: "s", label: "S" }, { key: "v", label: "V", type: "number" as const }],
      rows: Array.from({ length: 260 }, (_, i) => [`c${i}`, `s${i % 30}`, i]),
    };
    const capped = computeChartWidget({ id: "w", type: "bar", dataset: "wide", x: "x", y: ["v"], seriesBy: "s" }, wideDs, wideDs.rows);
    expect(capped.categories).toHaveLength(200);
    expect(capped.series).toHaveLength(20);
    expect(computeTableWidget({ id: "t-cap", type: "table", dataset: "wide" }, wideDs, wideDs.rows).rows).toHaveLength(50);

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

    const asc = computeTableWidget(
      { id: "t2", type: "table", dataset: "sales", columns: ["region", "mrr", "mrr", "unknown"] },
      sales, [...sales.rows, ["Q3", null, null, null, null, null, null]], { key: "region", direction: "asc" },
    );
    expect(asc.columns.map((c) => c.key)).toEqual(["region", "mrr"]);
    expect(asc.rows[0]?.[1]).toBe("EU");
    expect(asc.rows.at(-1)?.[1]).toBeNull();
  });

  it("encodes and linearly round-trips up to 4 KPIs within 240 chars", () => {
    const excerpt = encodeDashboardCardExcerpt(BASE);
    expect(excerpt!.length).toBeLessThanOrEqual(240);
    expect(parseDashboardCardExcerpt(excerpt)).toEqual([
      { label: "Total MRR", formattedValue: "$180K", deltaText: "+20.0%", deltaDirection: "up", positive: true },
      { label: "Churn Rate", formattedValue: "1.9%", deltaText: "-0.4pp", deltaDirection: "down", positive: true },
      { label: "P95 Latency", formattedValue: "115\u00A0ms", deltaText: "-23.3%", deltaDirection: "down", positive: true },
    ]);
    expect(parseDashboardCardExcerpt("Latency: 210ms △+25.0% · Revenue: $90K ▼-10.0% · NPS: 62 •0.0% · Plain: 42")).toEqual([
      { label: "Latency", formattedValue: "210ms", deltaText: "+25.0%", deltaDirection: "up", positive: false },
      { label: "Revenue", formattedValue: "$90K", deltaText: "-10.0%", deltaDirection: "down", positive: false },
      { label: "NPS", formattedValue: "62", deltaText: "0.0%", deltaDirection: "flat", positive: undefined },
      { label: "Plain", formattedValue: "42" },
    ]);
    expect(parseDashboardCardExcerpt(`Adversarial: ${"a ".repeat(2000)}`)).toHaveLength(1);
    expect(parseDashboardCardExcerpt("Plain narrative description")).toEqual([]);
    expect(encodeDashboardCardExcerpt({ description: "A".repeat(60), datasets: BASE.datasets, widgets: [BASE.widgets[6]!] }, 40))
      .toBe(`${"A".repeat(39)}…`);
  });
});
